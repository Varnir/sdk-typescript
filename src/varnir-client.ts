/**
 * The high-level Varnir SDK.
 *
 * Everything below is a wrapper over the primitives in this same package -
 * `signPayloadBase64`, `sendToAnyNode`, `gatewayGet`,
 * `buildApiKeyAuthHeaders` - which remain exported and are still the right
 * thing to reach for if you need a transaction shape this class doesn't
 * build. What this adds is that a caller never has to know a hostname, a
 * deployed contract's stream id, the `$i`/`$o`/`$r` shape of any Varnir
 * contract, or that API keys exist at all.
 *
 * Three ways in, matching the things a caller can actually have:
 *
 *   // Brand new: generates nothing for you, but puts your key on-chain.
 *   const client = await VarnirClient.onboard({privateKeyHex});
 *
 *   // Already onboarded: you kept both halves, so hand them over.
 *   const client = new VarnirClient({privateKeyHex, identity});
 *
 *   // Delegated: a separate scoped key, no onboarding key at all.
 *   const client = new VarnirClient({apiKey, identity});
 *
 * The identity is NOT re-derived from the key in the second case. It is
 * derivable (see computeIdentity below) but only for a key that was
 * onboarded through this exact path, and treating a locally-computed id as
 * authoritative is how you end up holding an identity that exists nowhere
 * on the ledger. If you have both, pass both.
 *
 * The third form is deliberately weaker, on purpose. `apiKey` is a SEPARATE
 * key pair - today an `addKey({role: 'offledger'})` ledger authority, with
 * its own `scopes` and its own `expire` - and a client built this way holds
 * no onboarding key at all. It can call anything that only talks to Varnir's
 * own API and that its scopes allow (`registerInvoice`, `listInvoices`, `createScannerInvoice`, webhook settings), but
 * any method that signs a real ledger transaction (`createWallet`, `send`)
 * throws instead of silently doing nothing. That asymmetry is the point:
 * it's what makes such a key safe to hand to a less-trusted process or a
 * third party - it can be withdrawn independently (`removeKey`) or left to
 * lapse on its own `expire`, and it was never able to touch funds or
 * ownership in the first place.
 *
 * Every write here is signed in this process and POSTed straight to a
 * chain node. No private key is ever sent anywhere, including to Varnir.
 */
import {assertValidL1Address} from './address.js';
import {sha256} from '@noble/hashes/sha256';
import {bytesToHex, utf8ToBytes} from '@noble/hashes/utils';
import {base58checkDecode} from '@varnir/btc-core';
import {secp256k1} from '@noble/curves/secp256k1';

import {gatewayGet, gatewayPost, GatewayHttpError} from './gateway-get.js';
import {buildApiKeyAuthHeaders} from './manual-sign.js';
import {
  generateKeyPair,
  keyTypeOf,
  onWirePublicKey,
  publicKeyForPrivateKey,
  samePublicKey,
  signPayload,
  type VarnirKeyType,
} from './pq-keys.js';
import {MinigateTransport} from './minigate-transport.js';
import {
  heldByPartition,
  heldOrderHashes,
  isInstantPast,
  orderNeedsApproval,
  orderProposalFromDoc,
  type OrderProposal,
  type PendingOrderApproval,
} from './order-proposals.js';
import {toTransactionSummary, type Receipt, type TransactionSummary} from './minigate-transport.js';
import {
  chainConfig,
  chainFromLedgerCode,
  fromRawAmount,
  resolveNetwork,
  toLedgerCode,
  toRawAmount,
  VARNIR_CHAINS,
  type EndpointOverrides,
  type VarnirChainInput,
  type VarnirLedgerCode,
  type VarnirNetwork,
  type VarnirNetworkConfig,
  contractRef,
  tryNetworkFacts,
} from './networks.js';
import {LedgerRejection, sendToAnyNode} from './send-to-any-node.js';
import type {LedgerResponse} from './send-to-any-node.js';
import {VarnirError, classifyRejectionMessage, markRepeatSafe} from './errors.js';
import {parsePlanLimit} from '@varnir/plan-limits';
import {
  HOLD_DISABLE_DELAY_MS,
  HOLD_LEARN_BATCH,
  HOLD_MS,
  heldInvoiceWallet,
  holdFromResponses,
  holdKindOfDoc,
  isPlausibleHoldCode,
  normaliseHoldCode,
  parseTransferHold,
  readWithdrawalHoldSetting,
  type TransferHold,
  type WithdrawalHoldSetting,
} from './withdrawal-hold.js';

export type {TransferHold, TransferHoldState, WithdrawalHoldSetting} from './withdrawal-hold.js';
import {TRADING_ENABLE_DELAY_MS, readTradingSetting, type TradingSetting} from './trading.js';
import {
  getWalletCheck as getWalletCheckFlow,
  listWalletChecks as listWalletChecksFlow,
  plansConfigured,
  quoteWalletCheck as quoteWalletCheckFlow,
  revokeWalletCheckShare as revokeWalletCheckShareFlow,
  runWalletCheck,
  shareWalletCheck as shareWalletCheckFlow,
  WalletCheckNotEnabledError,
  type CheckWalletOptions,
  type QuoteWalletCheckOptions,
  type WalletCheckContext,
  type WalletCheckPage,
  type WalletCheckQuote,
  type WalletCheckResult,
  type WalletCheckShare,
} from './wallet-check.js';
// $expire on every transaction, stamped before signing - see expiry.ts.
import {LEDGER_TX_TTL_MS, stampExpiry} from './expiry.js';
import {sendToStreamNode} from './entry-node.js';
import {DEFAULT_NODE_READ_QUORUM, DEFAULT_NODE_READ_TIMEOUT_MS, askNode, canonicalJson as nodeCanonicalJson, readStreamsFromNodes} from './node-read.js';
import {
  RECOVERY_SCHEME,
  effectiveRecoveryConfig,
  isRecoveryConfigured,
  recoveryAcknowledgeInput,
  recoveryApproveInput,
  recoveryBondInput,
  recoveryCancelInput,
  recoveryDisableInput,
  recoveryEpochOf,
  recoveryExpireInput,
  recoveryFinalizeInput,
  recoveryReleaseBondInput,
  recoverySetupInput,
  recoveryStartInput,
  recoveryTxBody,
  recoveryUpdateInput,
  type RecoveryConfig,
  type RecoveryRecord,
} from './recovery.js';
import {readTagFreeFeesOnFromNodes} from './tag-free-switch.js';
import {
  buildMemberWithdrawal,
  buildMembershipTransfer,
  identityTenancy,
  isSwitchOffTagRefusal,
  membershipTenancyId,
  proposalEscrowShard,
  feeBoundShape,
  quoteMemberFee,
  shardIndexFor as tenantShardIndexOf,
  shardStreamId as tenantShardStreamIdOf,
  type MemberWithdrawal,
  type MembershipTransfer,
  type TenantFeeQuote,
} from './tenant-tag.js';

/** How long a switch-off refusal of a self-added tenancy tag is remembered (see VarnirClient.tagFreeOff). */
export const TAG_FREE_OFF_MEMORY_MS = 5 * 60_000;
import {VarnirMarkets, findOrderInBook, orderStatusFromGateways, type MarketOrderStatus} from './markets.js';
import {readMarketOrder} from './markets-rules.js';
import {
  collectNotifications,
  type HeldPayment,
  type ListNotificationsOptions,
  type NotificationItem,
  type NotificationList,
  type NotificationSource,
} from './notifications.js';
import {signMessage} from './signed-message.js';
import {
  LedgerInvoices,
  type CreateInvoiceOptions,
  type RegisterInvoiceOptions,
  type VarnirInvoice,
  type VarnirInvoiceCancel,
  type VarnirInvoicePayment,
  type PayInvoiceOptions,
  type QuotePayInvoiceOptions,
  type VarnirInvoicePayQuote,
} from './ledger-invoices.js';
import type {ApiKeyPermission} from './api-key-permissions.js';
import {BITCOIN_DEFAULT_PAYOUT_SPEED, PAYOUT_SPEEDS, type PayoutSpeed} from './payout-speeds.js';

export {API_KEY_PERMISSIONS} from './api-key-permissions.js';
export type {ApiKeyPermission} from './api-key-permissions.js';
export {BITCOIN_DEFAULT_PAYOUT_SPEED, PAYOUT_SPEEDS} from './payout-speeds.js';
export type {PayoutSpeed} from './payout-speeds.js';

/** The literal name Varnir.Onboard passes to `newActivityStream` - part of the deterministic id's hash input, so it has to match exactly. */
const IDENTITY_STREAM_NAME = 'identity';

/** The literal name Varnir.Recovery's `runStart` passes to `newActivityStream` for the record it creates - see `VarnirClient.recoveryIds`. */
const RECOVERY_RECORD_STREAM_NAME = 'recovery';

/** Raw token balances live under this literal key on an identity's `layer2` map, same convention as minigate's own `token = '#native'` sites. */
const NATIVE_TOKEN_KEY = '#native';

/** Basis-point denominator (1 bps = 1/10000 = 0.01%) for marketOrder's slippage math. */
const BPS_DENOMINATOR = BigInt(10_000);

/** marketOrder's default slippage tolerance below the best crossing order's own rate: 50 bps = 0.5%. */
const DEFAULT_MARKET_SLIPPAGE_BPS = 50;

/** How long cancelOrder waits for the book to tell a market order apart before cancelling anyway. */
const CANCEL_BOOK_LOOKUP_MS = 2_500;

/** findOrderInBook bounded to CANCEL_BOOK_LOOKUP_MS overall (gatewayGet tries each gateway in turn): null on timeout. */
async function bookLookup(gateways: readonly string[], orderHash: string): Promise<unknown | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), CANCEL_BOOK_LOOKUP_MS);
  });
  try {
    return await Promise.race([findOrderInBook(gateways, orderHash, {timeoutMs: CANCEL_BOOK_LOOKUP_MS}), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Refuses to even ASK the ledger for a volatile document. The gateway blocks
 * these too (see minigate fetchFromChain), but catching it here means a bug
 * that fed a `:volatile` id into a read never puts a key share on the wire in
 * the first place.
 */
function assertReadableStreamId(id: string): void {
  if (id.includes(':volatile')) {
    throw new Error('Refusing to read a volatile document: it holds key-share material.');
  }
}

/**
 * Validates a caller-supplied idempotency expiry (absolute ms since epoch).
 * Returns it unchanged, or undefined when not supplied. A malformed value is
 * refused up front rather than silently producing an un-signable/expired tx.
 */
function validateExpireAt(expireAt: number | undefined, action: string): number | undefined {
  if (expireAt === undefined) return undefined;
  if (!Number.isInteger(expireAt) || expireAt <= 0) {
    throw new VarnirError(
      'VALIDATION',
      `${action}: idempotency expireAt must be a positive integer (absolute ms since epoch), got ${String(expireAt)}.`,
    );
  }
  return expireAt;
}

/** `$i.owner` additions for the repeat-payment guard, in wire order; validated client-side. */
function repeatFields(options: {ref?: string; repeat?: boolean}, method: string): {ref?: string; repeat?: true} {
  if (options.ref !== undefined && (typeof options.ref !== 'string' || options.ref.length < 1 || options.ref.length > 256)) {
    throw new VarnirError('VALIDATION', `${method}: ref must be a string of 1-256 characters`);
  }
  return {
    ...(options.ref !== undefined ? {ref: options.ref} : {}),
    ...(options.repeat === true ? {repeat: true as const} : {}),
  };
}

/**
 * Whether a treasury proposal's own `expiresAt` has passed - the same rule
 * Varnir.CryptoTransfer's confirm branch enforces (see its "Refuse a
 * proposal that has outlived its own recorded expiry" comment): a proposal
 * with NO `expiresAt` at all reads as expired, fail-closed, not as "unknown"
 * and not as "never expires". Shared by `getTransferProposal`,
 * `listPendingApprovals`, and `confirmTransfer`'s own client-side guard so
 * the three answer "is this still actionable" identically.
 *
 * THIS FAILS CLOSED, AND `isAuthorityExpired` BELOW FAILS OPEN. The two
 * conventions now live in one file and must never be copied onto each other:
 *  - A proposal is a pre-authorised PAYMENT. One raised before expiry existed
 *    carries no honest deadline to infer, and treating it as unbounded is the
 *    invoice paid twice. Missing => expired.
 *  - An authority is a KEY'S EXISTENCE. Almost every key ever issued has no
 *    `expire`, and treating those as lapsed would report every identity as
 *    locked out. Missing => never expires - and that is the ENGINE's own rule
 *    (activedefinitions `isAuthorityExpired`), not a choice this SDK makes.
 * Getting either backwards reads as "the control does nothing".
 *
 * Deliberately uses the real wall clock (`Date.now()`), unlike the contract,
 * which must use its consensus timestamp - this is a client-side courtesy
 * check only; the ledger is still the actual enforcement.
 */
function isProposalExpired(expiresAt: string | null | undefined, now: number = Date.now()): boolean {
  if (!expiresAt) return true;
  const at = new Date(expiresAt).getTime();
  return Number.isNaN(at) || now >= at;
}

/**
 * A treasury proposal read off its stream document, or null when the document
 * is not one. Shared by `getTransferProposal` and `inspectCreated`, which
 * reads each created stream once for both a proposal and a hold.
 */
function proposalFromDoc(id: string, raw: Record<string, unknown> | null): TransferProposal | null {
  const doc = raw as {
    requiresTreasury?: boolean;
    umid?: string;
    entry?: string;
    request?: Record<string, unknown>;
    recipient?: {stream?: unknown; wallet?: unknown; toAddress?: unknown};
    approved?: string;
    approvedAt?: string;
    proposedBy?: string;
    voided?: string;
    voidedAt?: string;
    expiresAt?: string;
    tenantFee?: {state?: unknown; shard?: unknown; tenantId?: unknown; fee?: unknown; asset?: unknown};
    invoice?: {id?: unknown; wallet?: unknown};
  } | null;
  if (!doc || doc.requiresTreasury !== true) return null;
  const expiresAt = doc.expiresAt ?? null;
  return {
    id,
    umid: doc.umid ?? '',
    request: (doc.request ?? {}) as TransferProposal['request'],
    ...(typeof doc.entry === 'string' ? {entry: doc.entry} : {}),
    ...(doc.recipient && typeof doc.recipient.stream === 'string'
      ? {
          recipient: {
            stream: doc.recipient.stream,
            ...(typeof doc.recipient.wallet === 'string' ? {wallet: doc.recipient.wallet} : {}),
            ...(typeof doc.recipient.toAddress === 'string' ? {toAddress: doc.recipient.toAddress} : {}),
          },
        }
      : {}),
    ...(doc.invoice && typeof doc.invoice === 'object' && typeof doc.invoice.id === 'string' && typeof doc.invoice.wallet === 'string'
      ? {invoice: {id: doc.invoice.id, wallet: doc.invoice.wallet}}
      : {}),
    approvedBy: doc.approved ?? null,
    approvedAt: doc.approvedAt ?? null,
    proposedBy: typeof doc.proposedBy === 'string' ? doc.proposedBy : undefined,
    voidedBy: doc.voided ?? null,
    voidedAt: doc.voidedAt ?? null,
    expiresAt,
    isExpired: isProposalExpired(expiresAt),
    ...(doc.tenantFee && typeof doc.tenantFee === 'object' && typeof doc.tenantFee.state === 'string' && typeof doc.tenantFee.shard === 'string'
      ? {
          tenantFee: {
            state: doc.tenantFee.state,
            shard: doc.tenantFee.shard,
            ...(typeof doc.tenantFee.tenantId === 'string' ? {tenantId: doc.tenantFee.tenantId} : {}),
            ...(typeof doc.tenantFee.fee === 'string' ? {fee: doc.tenantFee.fee} : {}),
            ...(typeof doc.tenantFee.asset === 'string' ? {asset: doc.tenantFee.asset} : {}),
          },
        }
      : {}),
  };
}

/**
 * Whether a LEDGER AUTHORITY has passed its own `expire` (Activeledger
 * 4.8.0+). A transcription of the engine's own
 * `ActiveDefinitions.isAuthorityExpired`, which is what actually decides
 * whether the key can still sign, so this must not diverge from it:
 *
 *   ABSENT `expire` MEANS NEVER EXPIRES - the engine fails OPEN here, on
 *   purpose. This is the OPPOSITE of `isProposalExpired` directly above, and
 *   the two must never be swapped. See that function's comment for why each
 *   is right where it is.
 *
 * Also fails open on an unparseable value, again matching the engine: its
 * comparison is `new Date(expire) <= new Date(at)`, and NaN fails every
 * comparison, so a corrupt `expire` leaves the key usable rather than
 * silently disabling it. `>=` (not `>`) because the engine's `<=` makes an
 * authority expiring exactly now already expired.
 *
 * Wall clock on purpose, like `isProposalExpired`: the ledger is the
 * enforcement; this answers "is this key still usable" for a reader.
 */
function isAuthorityExpired(expire: string | null | undefined, now: number = Date.now()): boolean {
  if (!expire) return false;
  const at = new Date(expire).getTime();
  return !Number.isNaN(at) && now >= at;
}

/**
 * An authority `expire` must be an absolute ISO 8601 instant with an explicit
 * zone (`Z` or `+/-HH:MM`). Identical to Varnir.Keys' own
 * `AUTHORITY_EXPIRE_ISO`: a zone-less date-time is parsed as the READER's
 * local time by `new Date()`, so nodes in different timezones would lapse the
 * key at different moments. The contract refuses it; this refuses it first,
 * with a message that says what to send instead.
 */
const AUTHORITY_EXPIRE_ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?(Z|[+-]\d{2}:\d{2})$/;

/**
 * The composite key for an asset partition (ledger network code + L2 token
 * key), for the reserved/available maps. The ':' separator can never appear in
 * either half (both are hex addresses, '#native', or short ledger codes), so
 * the join is unambiguous.
 */
function partitionKey(network: string, token: string): string {
  return `${network}:${token}`;
}

/** Parses a raw decimal-string amount to BigInt, or null if it is not a plain integer string - so a malformed order-book row degrades instead of throwing. */
function safeBigInt(value: string): bigint | null {
  if (!/^[0-9]+$/.test(value)) return null;
  return BigInt(value);
}

/** Plain BigInt GCD (both inputs are always non-negative here). Used to find the largest fill of a resting order that divides it evenly. */
function bigIntGcd(a: bigint, b: bigint): bigint {
  let x = a;
  let y = b;
  while (y !== BigInt(0)) {
    const next = x % y;
    x = y;
    y = next;
  }
  return x;
}

/** minigate labels a Tron USDT balance 'Tether'; the scanner already normalises the same alias for display. */
/**
 * Decimals for balances recorded BEFORE L2 partitions were keyed by contract
 * address, whose key is a symbol and not a resolvable address.
 *
 * It is not a token table any more and must not become one again. It was one
 * of five copies of the same information - minigate's, l1-relay's, the
 * transfer contract's, scanner-web's and this - and every one of them stopped
 * matching the moment the key changed. Anything current is resolved through
 * the on-ledger registry by `listTokens`.
 */
const LEGACY_SYMBOL_DECIMALS: Record<string, {symbol: string; decimals: number}> = {
  USDT: {symbol: 'USDT', decimals: 6},
  TETHER: {symbol: 'USDT', decimals: 6},
};

export type KeyMethod = 'standard' | 'mpc-tss';

export interface KeyPairHex {
  privateKeyHex: string;
  publicKeyHex: string;
}

/**
 * A token this network credits, as the on-ledger registry describes it.
 *
 * `address` is the L1 contract in minigate's normalised form - lowercase, no
 * 0x or Tron 41 prefix - and it is ALSO the key its L2 balance is stored
 * under. One string identifies the token everywhere, which is the point: a
 * symbol is neither unique across networks nor stable (the same asset was
 * "USDT" on Sepolia and "Tether" on Nile), while a contract address is both.
 */
export interface VarnirToken {
  /** Ledger network code, e.g. 'TRX-NILE'. */
  network: string;
  /** L1 contract address, normalised. Also the L2 partition key. */
  address: string;
  /** For display only. Never trust it to identify a token. */
  symbol: string;
  decimals: number;
  /** Whether transfers of it bear the Varnir fee. */
  chargeable: boolean;
  /** A disabled token keeps its balances readable but takes no new deposits. */
  enabled: boolean;
}

export interface VarnirWallet {
  /** The wallet's own ledger stream id - what you name in a send or an invoice. */
  id: string;
  /** The L1 address people actually pay into. */
  address: string;
  chain: VarnirChainInput;
  /** The chain's native ticker (ETH, TRX). */
  symbol: string;
  keyMethod: KeyMethod;
}

export interface VarnirBalance {
  chain: VarnirChainInput | null;
  /**
   * null for the chain's native asset, otherwise the token's L1 CONTRACT
   * ADDRESS, normalised - the L2 partition key itself.
   *
   * This used to be the ticker. It changed because a ticker is not an
   * identity: "USDT" meant one contract on Sepolia and another on Nile, and
   * two tokens on one network may legitimately share a symbol. Match on this;
   * show `symbol`.
   */
  token: string | null;
  /** Display ticker, from the on-ledger token registry. Falls back to `token` when the registry does not describe it. */
  symbol: string;
  /** Raw on-chain integer, as a decimal string. */
  raw: string;
  /** Human decimal string, or null when the token is not in the registry so its decimals are genuinely unknown. */
  amount: string | null;
  /** Decimals used for `amount`, or null when unknown. Exposed so callers doing their own arithmetic need not guess. */
  decimals: number | null;
  /**
   * Raw smallest units of this asset committed to THIS identity's OWN open
   * resting orders (the sum of their `give` amounts on this partition).
   *
   * ADVISORY ONLY. Fund safety is guaranteed by Varnir.Swap regardless (it
   * re-checks balance at fill and rejects); this figure exists so a caller does
   * not accidentally spend a balance out from under its own resting order and
   * strand it as an unfillable phantom. `"0"` when there are none - or when the
   * open-orders fetch failed and reserved could not be computed (see
   * `reservedKnown`). Best-effort: a failure here never fails `getBalances`.
   */
  reserved: string;
  /**
   * Raw smallest units spendable now = `raw` - `reserved`, floored at 0. Equals
   * `raw` when nothing is reserved. Human form: `fromRawAmount(available, decimals)`.
   */
  available: string;
  /**
   * false when the open-orders fetch failed, so `reserved` defaulted to `"0"`
   * and `available` to `raw` (advisory best-effort). true when reserved was
   * actually computed (including a real zero).
   */
  reservedKnown: boolean;
  /**
   * Raw smallest units held by this identity's APPROVED orders (Varnir.Swap
   * `orderHold`, treasury trading design 5.5). Approval moves an order's
   * whole give out of the balance into the hold, so this is NOT part of
   * `raw` and NOT counted again in `reserved`: the identity's total on this
   * asset is `raw + held`. `"0"` when nothing is held. An asset that is only
   * held (its whole balance approved into orders) still appears, with `raw`
   * `"0"`.
   */
  held: string;
}

export interface VarnirTransfer {
  /** The ledger's own transaction id. Poll `getTransfer(umid)` for completion. */
  umid: string;
  /**
   * The wallet the caller asked to send from. The wallet that actually signs
   * is chosen by the gateway at signing time against its own fresh L1 view
   * (see minigate's `selectSigningWallet`) and is not known synchronously
   * here - read it back from `getTransfer(umid)` once the send has settled
   * if the actual signing address matters. Set only when the caller passed
   * `SendOptions.wallet`; a send given just a `chain` leaves it undefined.
   */
  wallet?: VarnirWallet;
  /**
   * Set when the send did NOT move any money: this identity has a treasury
   * and the amount was over its limit, so the ledger stored the request for
   * a treasury key to confirm instead.
   *
   * Always check this before telling anyone the money is on its way. The
   * umid above is real and the transaction succeeded - it just succeeded at
   * recording a proposal, not at sending.
   */
  proposal?: TransferProposal;
  /**
   * Set when the ledger accepted and debited the payment but is HOLDING it
   * for 24 hours: the new-recipient protection, because this identity has
   * never paid this recipient before (the new-recipient hold design). Like
   * `proposal`, the umid is real and the transaction succeeded - but nothing
   * has reached the recipient yet. Check this too before telling anyone the
   * money is on its way.
   *
   * Set on an L1 withdrawal (`settledOn: 'l1'`, `hold.kind: 'l1'`) and on a
   * ledger transfer (`settledOn: 'ledger'`, `hold.kind: 'l2'`). The owner is
   * emailed a cancel link and a speed-up code; `speedUpTransfer(hold.id,
   * code)` releases it at once with the owner key, `cancelHeldTransfer(hold.id)`
   * puts the amount (and a native send's gas hold) back. `waitForTransfer` throws `WITHDRAWAL_HELD`
   * for it rather than polling for a day. Payout bots that pay new
   * recipients all the time can turn the protection off with
   * `setWithdrawalHold(false)` (takes 24 hours).
   *
   * Never set while Varnir.CryptoTransfer's hold kill switch is off.
   */
  hold?: TransferHold;
  /**
   * Which settlement path `send()` actually took: `'ledger'` when the
   * recipient was a Varnir identity or an address of a Varnir wallet (moved
   * by `transferOnLedger`, no L1 gas), `'l1'` when it went out over the
   * chain (the pre-existing withdrawal path). See `SendOptions.settlement`.
   * Optional because `confirmTransfer` also returns a `VarnirTransfer` and
   * does not yet report it - only `send()`'s own result is guaranteed to
   * carry this.
   */
  settledOn?: 'ledger' | 'l1';
  /**
   * The payout speed this L1 withdrawal asked for: `SendOptions.speed`, or
   * `'economy'` when the caller omitted it. Set only on an L1 withdrawal that
   * actually went out - absent on a ledger settlement (which has no payout to
   * speed up) and on a `proposal` (nothing went out; the speed is not carried
   * into the proposal, and `confirmTransfer` does not record one). Present,
   * and recorded, on a HELD withdrawal: it applies once the hold is released.
   *
   * Not acted on yet: every withdrawal goes out immediately and is charged at
   * the Standard rate whatever this says. See `SendOptions.speed`.
   */
  speed?: PayoutSpeed;
  /**
   * Whether Varnir's API stored the speed choice, set only when the caller
   * passed `SendOptions.speed` explicitly (an omitted speed is the default
   * and is not sent anywhere). `true` when the API answered 2xx - including
   * "already recorded", since the first choice for a umid wins. `false` when
   * it could not be recorded: the API was unreachable or refused it, or this
   * client's key is not the identity's own onboarding key (the route only
   * accepts that key - see `recordWithdrawalSpeed`).
   *
   * `false` never means the send failed. The money already moved; only the
   * record of a preference nothing charges on yet is missing.
   */
  speedRecorded?: boolean;
  /**
   * Set when the send named this identity's tenancy shard: a member's ledger
   * transfer (tagged, see `LedgerTransferOptions.tenant`) or a member-paid L1
   * withdrawal (W2: the tenancy's `rates.withdrawal` fee goes to the shard,
   * Varnir's price from the member's own credits). `quote` is the tenancy fee
   * quoted at build time, the most the ledger charges when a cap was passed.
   * Absent when the send went untagged (a hub user, or tag-free fees off).
   */
  tenant?: {shardId: string; quote: {fee: string; total: string; base?: string; overlay?: string}};
}

/**
 * A transfer the ledger accepted but deliberately did NOT execute, because
 * this identity has a treasury and the amount was over its limit. It sits
 * as its own stream until a treasury key confirms it.
 *
 * The terms below are the ones the ledger stored. A confirmer cannot change
 * them - Varnir.CryptoTransfer copies network/token/amount/to back out of
 * this record over whatever the confirming transaction claimed - which is
 * what makes confirmation safe to delegate to a key you trust less than
 * your own.
 */
export interface TransferProposal {
  /** The proposal's own stream id. This is what `confirmTransfer` takes. */
  id: string;
  /** The umid of the transaction that proposed it. */
  umid: string;
  /** The terms as stored. A confirmer executes exactly these. */
  request: {
    network?: string;
    token?: string;
    amount?: string;
    to?: string;
    [key: string]: unknown;
  };
  /**
   * The entry point the proposal will execute: `'transfer'` for an on-ledger
   * transfer, `'payinvoice'` for an invoice paid from the balance, `'sign'` for
   * an L1 withdrawal. Absent only on a malformed doc.
   */
  entry?: string;
  /**
   * Who an on-ledger transfer (`entry: 'transfer'`) credits, as the ledger
   * stored it at the raise: the recipient identity stream, and the wallet and
   * paid address when the transfer named them. The confirm restores these from
   * the proposal, never from the confirming transaction. Absent on a
   * withdrawal, and on a transfer proposal raised before the ledger stored a
   * recipient - such a proposal cannot be confirmed; void and resubmit it.
   */
  recipient?: {stream: string; wallet?: string; toAddress?: string};
  /**
   * The invoice a `payinvoice` proposal pays, as the ledger stored it at the raise: the invoice id and the wallet it is
   * paid to. `confirmTransfer` names both again (`$o.invoice`, `$o.wallet`), as the ledger requires. Absent on any other
   * entry; a `payinvoice` proposal without it cannot be confirmed (void it and pay again).
   */
  invoice?: {id: string; wallet: string};
  /**
   * The tenancy fee a co-sign raise holds in escrow (tag-free tenancy fees on, Varnir.CryptoTransfer
   * tenantRaiseBook): `state` "held" until the confirm pays it to `shard` ("paid") or a void refunds it
   * ("refunded"); `fee` in the transfer's own asset (`asset`, "<network>:<token>"). `confirmTransfer` names `shard` as
   * `$o.tenant` while it is held, as the ledger requires. Absent when the proposal holds no fee.
   */
  tenantFee?: {state: string; shard: string; tenantId?: string; fee?: string; asset?: string};
  /** The umid of the confirming transaction once executed, else null. A proposal is single-use. */
  approvedBy: string | null;
  /** When it was confirmed, else null. */
  approvedAt: string | null;
  /**
   * The key hash of the authority that raised this proposal (Varnir.CryptoTransfer's
   * own `proposedBy`), when the ledger recorded one. `confirmTransfer` compares
   * this against the confirming key's own hash to refuse a self-confirmation.
   * Optional so an older/partial stream document doesn't break this type.
   */
  proposedBy?: string;
  /** The umid of the voiding transaction once voided (Varnir.CryptoTransfer's own `voided`), else null. A proposal is single-use, the same as `approvedBy`. */
  voidedBy: string | null;
  /** When it was voided, else null. */
  voidedAt: string | null;
  /**
   * The absolute ISO instant this proposal stops being confirmable, exactly
   * as Varnir.CryptoTransfer's commit() stamped it - null only for a proposal
   * raised before expiry existed. See `isExpired` before treating null as
   * "never expires": the contract treats a missing `expiresAt` as already
   * expired, not as unbounded.
   */
  expiresAt: string | null;
  /**
   * Whether this proposal can still be confirmed, computed the same way the
   * contract's own confirm branch computes it (missing/unparsable/past
   * `expiresAt` all read as expired). Answers "is this still actionable"
   * without a caller having to recompute the rule itself.
   *
   * FAILS CLOSED, unlike `VarnirLedgerKey.isExpired`, which fails OPEN on a
   * missing `expire` because that is the ledger engine's own rule for an
   * authority key. Both conventions are correct where they are and both now
   * live in this file; do not copy either implementation onto the other. See
   * `isProposalExpired`/`isAuthorityExpired`.
   */
  isExpired: boolean;
}

/**
 * A proposal awaiting confirmation, as summarised on the identity's own
 * stream. Enough to decide whether to act; `getTransferProposal(id)` reads
 * the proposal stream itself, which stays the authority on the terms.
 */
export interface PendingApproval {
  /** The proposal's stream id - what `confirmTransfer` takes. */
  id: string;
  /** The umid of the transaction that proposed it. */
  umid: string;
  network: string | null;
  token: string | null;
  /** Raw smallest-unit amount, as stored. */
  amount: string | null;
  to: string | null;
  /** When it was proposed, as the ledger recorded it. */
  at: string | null;
  /** The absolute ISO instant this proposal stops being confirmable - see `TransferProposal.expiresAt`. Carried on the identity's own pending summary, so this needs no second read. */
  expiresAt: string | null;
  /** Whether this proposal can still be confirmed - see `TransferProposal.isExpired` for the exact rule (no `expiresAt` reads as expired). */
  isExpired: boolean;
}

/** One wallet's real on-chain native balance, as read for wallet selection. */
export interface VarnirWalletL1Balance {
  wallet: VarnirWallet;
  /** Raw smallest-unit balance at the wallet's own L1 address, or null if no provider could answer for it. */
  raw: string | null;
  /** Human decimal form of `raw`, or null when unavailable. */
  amount: string | null;
}

export type {VarnirInvoice, VarnirInvoiceCancel, VarnirInvoicePayment, PayInvoiceOptions, QuotePayInvoiceOptions, VarnirInvoicePayQuote, CreateInvoiceOptions, RegisterInvoiceOptions} from './ledger-invoices.js';

/**
 * One invoice as `listInvoices`/`getInvoice` read it back - the lifecycle
 * `createInvoice` alone can't answer: is it paid yet?
 *
 * Backed by `GET /api/users/:id/invoices` (the scanner's app/api/users/
 * [id]/invoices/route.ts), which is the only read route the platform has -
 * there is no single-invoice endpoint (see `getInvoice`'s own comment).
 */
export interface VarnirInvoiceRecord {
  id: string;
  /** The identity this invoice was raised against. */
  owner: string;
  /** Every wallet it can be paid on - the route's own `wallet_ids`/`wallet_id` fallback, already split. */
  walletIds: string[];
  /** The first of `walletIds`, resolved to its L1 address server-side. Null only if that wallet could not be found. */
  address: string | null;
  name: string;
  description: string | null;
  reference: string | null;
  /** Human decimal amount due, e.g. '12.5'. */
  amount: string;
  /** 'native', or a token's L1 contract address - see `createInvoice`'s own `currency` note. */
  currency: string;
  callbackUrl: string | null;
  /** Ms since epoch. */
  createdAt: number;
  /** Whether confirmed deposits already cover `amount` - the platform's own `isInvoicePaid`. */
  paid: boolean;
}

/** The raw JSON row `GET /api/users/:id/invoices` actually returns - `InvoiceRow` (the scanner's invoices.ts) spread with `address`/`paid` added. Mapped to `VarnirInvoiceRecord` by `toInvoiceRecord`. */
interface InvoiceListRow {
  id: string;
  owner: string;
  wallet_id: string;
  wallet_ids: string | null;
  name: string;
  description: string | null;
  reference: string | null;
  amount: string;
  currency: string;
  callback_url: string | null;
  created_at: number;
  address: string | null;
  paid: boolean;
}

/**
 * One deposit's read-side status, so a receiving agent can see one before
 * AND after it credits - `MinigateTransport.resolveL1Deposit` alone only
 * ever answers "credited or not", with no notion of "still on its way".
 */
export interface VarnirDepositStatus {
  /** Normalised to the alias spelling ('sep', 'niles', 'tbnb'). */
  chain: VarnirChainInput;
  txHash: string;
  /**
   * 'confirmed' once Varnir.Deposit has credited it (an `umid` exists).
   * 'pending' once an independent L1 cross-check has actually SEEN the
   * transaction, but Varnir has not credited it yet.
   * 'unknown' when neither side has anything to report - which is NOT proof
   * the deposit doesn't exist, only that this chain has no independent pull
   * provider configured (the minigate's pull-providers.ts's PULL_PROVIDERS
   * list is short) or none of them could find it just now.
   */
  status: 'confirmed' | 'pending' | 'unknown';
  /** The ActiveLedger transaction that credited this deposit - only once `status` is 'confirmed'. */
  umid: string | null;
  /** The depositing identity, read out of the crediting transaction - only once `status` is 'confirmed'. */
  userStream: string | null;
  /** An independent L1-side cross-check (minigate's `/pull-verify`), when one answered. Null when no configured provider covers this chain or none could find the transaction. */
  l1: {provider: string; blockNumber: number | null; status: 'success' | 'failed' | null} | null;
}

/**
 * One authority key attached to this identity's own ledger stream -
 * `listLedgerKeys`'s return shape. Read straight off the stream (the
 * identity's `:stream` meta authorities joined with its state
 * `restrictions`, on the key hash) rather than through the scanner's
 * `/api/users/:id/ledger-keys` route, which filters the owner out and
 * carries no scopes/policy - this is the single source per the unified-keys
 * design; that route stays a Phase 3 concern.
 */
export interface VarnirLedgerKey {
  publicKey: string;
  type: string;
  /** A treasury key is typically 80, a plain proposer lower. The stake-100 owner/onboarding key is now surfaced too (see `isOwner`), not filtered. */
  stake: number;
  label: string | null;
  /** The transaction that attached this key, when known - null for one that predates key-change eventing. */
  umid: string | null;
  /** Derived role: owner|offledger|dual|verifier|readonly|proposer. */
  role: 'owner' | 'offledger' | 'dual' | 'verifier' | 'readonly' | 'proposer';
  /** true for the stake-100 onboarding/owner key (surfaced, not hidden). */
  isOwner: boolean;
  /** Off-ledger REST scopes from restrictions[hash].scopes, or []. */
  scopes: KeyScopes;
  /** On-ledger spend policy from restrictions[hash].policy, or null. */
  policy: SpendPolicy | null;
  /**
   * The absolute ISO instant this key stops being able to sign
   * (Activeledger 4.8.0+), exactly as stored on the authority - or null when
   * the authority carries no `expire` field, which is the case for almost
   * every key ever issued.
   *
   * NULL MEANS NEVER EXPIRES. Read `isExpired` before treating it as
   * anything else; the rule here is the inverse of
   * `TransferProposal.expiresAt`, where a missing value means already expired.
   */
  expire: string | null;
  /**
   * Whether this key has already lapsed, computed the way the ENGINE computes
   * it (`ActiveDefinitions.isAuthorityExpired`): no `expire` => false, an
   * unparseable `expire` => false, otherwise `now >= expire`.
   *
   * THE FAIL-OPEN IS DELIBERATE AND IS NOT THE PROPOSAL RULE. A key with no
   * `expire` reads as NOT expired. `TransferProposal.isExpired` does the
   * opposite for a missing `expiresAt` (fail closed) because it guards a
   * pre-authorised payment; this guards a key's existence, where failing
   * closed would report every pre-4.8.0 key on every identity as dead.
   */
  isExpired: boolean;
}

export interface VarnirWebhookSettings {
  /** null until setWebhookUrl has been called at least once. */
  callbackUrl: string | null;
  /**
   * The HMAC-SHA256 secret every delivery to this identity is signed with,
   * regardless of whether it went to this URL or a per-invoice override -
   * a receiver's verification code never has to change based on which
   * invoice a delivery is for. Returned every time, not just on creation:
   * unlike an API key, this is meant to be read indefinitely to keep
   * verifying `X-Varnir-Signature` on the receiving end.
   */
  secret: string | null;
}

export interface VarnirClientOptions {
  /** Defaults to 'testnet' - the only public network today. */
  network?: VarnirNetwork;
  /**
   * The identity's own onboarding key. Required for anything that signs a
   * real ledger transaction (`createWallet`/`getWallet`/`send`). Omit it
   * only when this client should never be able to do that - pass `apiKey`
   * instead, and those methods throw rather than silently needing a key
   * that was never given.
   */
  privateKeyHex?: string;
  /**
   * A separate key already attached to this identity - normally an
   * `addKey({role: 'offledger', scopes})` ledger authority, or the wallet
   * UI's equivalent - usable in place of `privateKeyHex` for a client that
   * should only ever touch Varnir's own API, never the ledger. The same as
   * constructing with no key and calling `useApiKey` immediately after, just
   * in one step. See this file's own top comment for why this is
   * deliberately weaker than `privateKeyHex`.
   *
   * (The option is named `apiKey` for history, not for storage: there is no
   * separate API-key store any more. It is just "the key this client signs
   * REST with instead of the onboarding key.")
   */
  apiKey?: KeyPairHex;
  /** The identity stream this key is registered against. */
  identity: string;
  /** For a private or local deployment - see EndpointOverrides. */
  endpoints?: EndpointOverrides;
  /**
   * The reserved/available guard (see `getBalances`, `send`, `createOrder`) is
   * ADVISORY and BEST-EFFORT by default: if the open-orders fetch fails, the
   * operation proceeds (fund safety is the contract's job regardless), and the
   * failure is surfaced via `console.warn`. Set this to `true` to make a failed
   * open-orders fetch a hard error on the money path instead - for a caller
   * that would rather fail closed than send without the phantom-order check.
   * Default `false`.
   */
  strictReservedGuard?: boolean;
  /**
   * How reads made straight from the ledger nodes (today: the tenant master, a sub-tenant's parent and this
   * identity's `tm` for `transferOnLedger({tenant})`, via `POST /a/stream`) are accepted (node-read.ts). Default 1:
   * ONE node, the first in `ledgerNodes` order (the order sends try them); the next node is asked only when one gives
   * no usable answer (unreachable, timed out, non-2xx, not a JSON array, over the size caps, the stream locked, or an
   * unreadable document). "Not found" from a node that answers is its answer. A whole number >= 2 opts in to strict
   * mode: every node is asked at once and that many must return the same state (`_rev`, `umid` and content). Anything
   * else throws. One node is enough by default because the ledger re-reads the tenant, shard, fee and membership when
   * it runs the transfer and refuses a fee above the signed `maxFee`: a wrong read costs a refusal, never funds.
   */
  nodeReadQuorum?: number;
  /**
   * When a node read gets no answer (strict: cannot reach `nodeReadQuorum`), read that stream through the Varnir gateways' `/console/stream`
   * instead (the pre-2026-11-08 path, one gateway's word). Default `false`: no gateway is asked, and the read fails
   * with `TENANT_READ_FAILED`.
   */
  nodeReadGatewayFallback?: boolean;
  /**
   * Invoice reads (the pay-to address, the next free amount, the token registry, the retry lookups) need 2 agreeing
   * ledger nodes unless the configured invoices contract is the testnet's. `true` lets them use `nodeReadQuorum` (one
   * node by default) anyway: only for a private dev/test ledger. Default false.
   */
  allowSingleNodeInvoiceReads?: boolean;
  /**
   * Social recovery reads (a guardian config, a record's approvals and withdraw counts, the bond in force) need 2
   * agreeing ledger nodes and never use the gateways: an approval's epoch or a "protected" answer must not rest on one
   * node. `true` lets them use `nodeReadQuorum` (one node by default): only for a private dev/test ledger. Default false.
   */
  allowSingleNodeRecoveryReads?: boolean;
}

export interface OnboardOptions {
  network?: VarnirNetwork;
  privateKeyHex: string;
  endpoints?: EndpointOverrides;
}

export interface GetWalletOptions {
  /**
   * 'standard' splits the key with Shamir across the node quorum in a
   * single confidential VM; 'mpc-tss' generates it with multi-party
   * computation so the key is never whole in one place. Both pools are real; 'standard' is
   * larger and faster to draw from.
   */
  keyMethod?: KeyMethod;
  /**
   * Wait for the new wallet to appear in Varnir's own wallet index before
   * returning (default true). The scanner checks ownership against that
   * index, not the ledger (a scanner-only invoice, and the registration of a
   * ledger invoice's display copy), and the index is fed asynchronously by the
   * gateway - so for a few seconds after the assignment commits those checks
   * fail. Waiting here is what makes `createScannerInvoice` and
   * `registerInvoice` work immediately afterwards. (`createInvoice` reads the
   * wallet from the ledger nodes itself.)
   */
  waitForIndex?: boolean;
  indexTimeoutMs?: number;
  /** For a tenant member: names its tenant (see `WalletMemberOf`). Optional. */
  memberOf?: WalletMemberOf;
}

/**
 * For a member of a tenant (an identity that joined one). While Varnir
 * charges tenants for deposit wallets, a member's untagged wallet is refused
 * unless its tenant cannot take the wallet itself (not on the credit float,
 * or suspended). The ledger finds the tenant from the membership record
 * when the record names it (`tm.m`); naming it here is the fast path, and
 * the only way for a record that does not. Each stream is sent as a
 * read-only `$r`, so none is locked. The wallet is then priced to this
 * identity like anyone else's (the sign-up wallet and the allowance count).
 */
export interface WalletMemberOf {
  /** The tenant master stream id (64 hex, `$r.memberOf`), checked against this identity's membership record. */
  master: string;
  /** A sub-tenant's parent master stream id (64 hex, `$r.memberParent`), for a suspended parent. */
  parent?: string;
}

export interface LedgerTransferOptions {
  /** The recipient IDENTITY (not an L1 address) - as returned by onboard/computeIdentity. */
  to: string;
  /** Which chain's pooled balance to move - the alias ('niles', 'sep') or the ledger code ('TRX-NILE', 'SEP'); see `chainConfig`. */
  chain: VarnirChainInput | VarnirLedgerCode;
  /**
   * The token's L1 contract address, or omitted for the chain's native asset.
   * Resolved against the on-ledger registry for its decimals, so a token the
   * registry does not describe is refused rather than scaled by a guess.
   */
  token?: string;
  /** Human decimal amount, e.g. '12.5'. */
  amount: string | number;
  /**
   * Idempotency handle (core-contract.md section 7). An absolute ms-since-epoch
   * expiry to stamp in place of the default `Date.now()` + TTL. Pass the SAME
   * value across a caller-level retry of the same logical transfer and the
   * signed bytes - and the umid - are identical, so the ledger dedupes the
   * resubmission instead of moving the money twice. Omit for the default (a
   * fresh expiry each call); doing so does NOT change what existing callers sign.
   */
  expireAt?: number;
  /**
   * The recipient's WALLET stream id, when `to` was resolved from an L1
   * address rather than named directly - written as `$o.to.wallet`. The
   * contract checks it against the wallet's own on-ledger owner and refuses
   * the credit if they no longer match (e.g. the wallet's owner identity was
   * since recovered to a successor). Omit when `to` is the identity itself.
   */
  wallet?: string;
  /**
   * The L1 address this transfer is standing in for, when it was raised on
   * behalf of an address-routed `send()` - written as `$i.owner.toAddress`.
   * Recorded for audit/display only: the contract still credits `to` (and
   * checks it against `wallet`), never this string.
   */
  toAddress?: string;
  /**
   * Payment reference (invoice id, memo, schedule slot). Part of the ledger's
   * repeat-payment fingerprint: two sends that differ only in `ref` are
   * different payments. Any key may set it. 1-256 characters.
   */
  ref?: string;
  /**
   * Deliberately repeat an identical payment made in the last 10 minutes.
   * Only the stake-100 OWNER key may set this; any other key is refused
   * (`NOT_OWNER`, "Repeat override needs the owner key"). Omit otherwise.
   */
  repeat?: boolean;
  /**
   * Tag this transfer for a tenant this identity is a MEMBER of, in the
   * tenant's `membership` signing mode (sub-tenancy spec §4.5): `id` is the
   * tenant's (or sub-tenant's) master stream id, the one the identity joined.
   * The SDK reads that master (and a sub-tenant's parent) and this identity's
   * own `tm` record, refuses early (`TENANT_NOT_MEMBER`, no record or revoked;
   * no lease, so `tm.expires` is not read; `TENANT_NEEDS_GATEWAY` for a `live` tenant),
   * then builds the tagged transfer exactly as the tenant gateway's
   * /v1/prepare would (`$i.owner.tenant` with the quoted fee as `maxFee`, the
   * shard as an unsigned `$o.tenant`) and sends it to the ledger nodes itself.
   * No tenant-gateway signature is needed. The tenant fee is charged on top
   * of the amount, in the same asset; the result's `tenant.quote` says how
   * much. The reads need NO gateway: they go straight to the public ledger
   * nodes (`POST /a/stream`): by default from one node, the first in
   * `ledgerNodes` order that gives a usable answer; with `nodeReadQuorum` >= 2,
   * from every node at once, used only when that many return the same state
   * (`_rev`, `umid` and content; node-read.ts). A read that is not found, that
   * no node answers, or that the nodes do not agree on is
   * `TENANT_READ_FAILED`, never taken to mean "not a member". The old gateway read (`/console/stream`) is used
   * only as a fallback, and only with `nodeReadGatewayFallback: true`. Not
   * taken by `send()`.
   *
   * ENTRY NODE. The transfer writes the tenant's shard, so it is sent through
   * the tenant family's entry node, picked by rendezvous hashing over the
   * POSITIONS in `ledgerNodes` (entry-node.ts), the same node the tenant
   * gateway and the minigates use. Overriding `ledgerNodes` with another order
   * or count picks a different node, and two writes to one shard entering
   * through different nodes lock it for about 70 s (neither commits). Keep
   * the network's own list (node1..node4, in order) when using this option.
   *
   * Sent this way, a transfer skips the tenant gateway's per-IP rate limit
   * and its activity log. That is no limit bypass: transfers have no
   * per-asset minimums or daily caps at the gateway; the ledger checks the
   * tag, the membership and the fee.
   *
   * OMITTED (the usual case, and every `send()`): the SDK reads this
   * identity's own stream and, when its membership record (`tm`) names a
   * tenancy (`tm.m`) that is live, not stopped, signs in `membership` mode
   * and still counts this identity a member (identityTenancy, the ledger's
   * own rule), names the one valid shard for that tenancy: with
   * `maxTenantFee`, the tagged form above with that cap as `maxFee`; without
   * it, the tag-free form (`{version}`, no id and no bound, the ledger refuses a fee above 3% of the amount; feeBoundShape). A
   * member with no record, a record without `m`, a revoked membership, a
   * stopped or `live` tenancy sends untagged, as before. Tag-free tenancy
   * fees (`tenantFeeFromIdentity`) refuse a member's untagged send once they
   * are on; until then a tag this SDK added on its own that the ledger
   * refuses only because they are off (a shard named with no id, a co-sign
   * raise, a spending-policy key, a shard out of credits:
   * SWITCH_OFF_TAG_REFUSALS) is sent once more
   * untagged. An own stream that cannot be read sends untagged (the ledger
   * decides); a tenancy that cannot be read is `TENANT_READ_FAILED`.
   */
  tenant?: {id: string};
  /**
   * OPTIONAL, HIGHLY RECOMMENDED: the most tenancy fee this transfer may
   * carry, in the asset's smallest unit (a whole-number string): pass the fee
   * the user was shown. A tagged transfer signs it as its fee bound
   * (`$i.owner.tenant.maxFee`). The ledger: no cap, the send processes (refused if the fee is above 3% of the amount, and refused right after a fee rise until
   * a cap is signed); fee <= cap, it processes; fee > cap, it fails. A cap
   * below the fee quoted at build time is refused here, before signing
   * (VALIDATION). With no cap the SDK signs no bound for a tag it adds on its
   * own (it does not fill one in); a tenancy named in `tenant` keeps the
   * gateway's shape (the quote as `maxFee`).
   */
  maxTenantFee?: string;
}

/** One side of a swap: an identity giving an asset. */
export interface SwapLeg {
  /** The identity giving this asset (onboard/computeIdentity). */
  identity: string;
  /** Which chain's pooled balance to move - the alias ('niles', 'sep') or the ledger code ('TRX-NILE', 'SEP'); see `chainConfig`. */
  chain: VarnirChainInput | VarnirLedgerCode;
  /** The token's L1 contract address, or omitted for the chain's native asset. */
  token?: string;
  /** Human decimal amount, e.g. '12.5'. */
  amount: string | number;
}

export interface SwapOptions {
  /** The maker's leg — what the maker gives. */
  maker: SwapLeg;
  /** The taker's leg — what the taker gives. */
  taker: SwapLeg;
}

/**
 * An in-flight swap transaction: built once, then signed by BOTH parties before
 * it is submitted. `$sigs` accumulates one entry per identity. Pass it between
 * the two clients' `signSwap` calls, then `submitSwap`.
 */
export interface SwapTx {
  $sigs: Record<string, string>;
  $tx: unknown;
}

/** One asset leg of a resting order — a SwapLeg without the identity (the maker is `this` client). */
export interface OrderLeg {
  /** Which chain's pooled balance to move - the alias ('niles', 'sep') or the ledger code ('TRX-NILE', 'SEP'); see `chainConfig`. */
  chain: VarnirChainInput | VarnirLedgerCode;
  /** The token's L1 contract address, or omitted for the chain's native asset. */
  token?: string;
  /** Human decimal amount, e.g. '12.5'. */
  amount: string | number;
}

export interface CreateOrderOptions {
  /** What the maker gives. */
  give: OrderLeg;
  /** What the maker wants in return (the taker gives this). */
  want: OrderLeg;
  /** When the order expires, ms since epoch. The contract rejects a fill past it. */
  expireMs: number;
  /**
   * Idempotency handle (core-contract.md section 7). The `salt` to sign into the
   * order instead of a fresh random one. An order's umid/orderHash derives from
   * its signed bytes, of which `salt` is the only otherwise-random field, so
   * pass the SAME salt (with identical give/want/expireMs) across a retry and
   * you reproduce the SAME `orderHash` - idempotent to post. Omit for the
   * default (a fresh random salt each call). Must be a hex string when supplied.
   */
  salt?: string;
}

/**
 * A maker-signed resting order, ready to post to a matcher and later fill.
 *
 * The maker signs it off-ledger with `createOrder` and can then go offline; a
 * taker fills it with `fillOrder`. `orderHash` is computed EXACTLY as the
 * Varnir.Swap contract computes it — the hex SHA-256 of `JSON.stringify(order)`
 * — so it is a stable id for the consume/cancel marker on both sides.
 */
export interface SignedOrder {
  order: {
    /** The maker's identity (the signer). */
    maker: string;
    /** What the maker gives: ledger network code, L2 partition token key, raw amount. */
    give: {network: string; token: string; amount: string};
    /** What the maker wants: ledger network code, L2 partition token key, raw amount. */
    want: {network: string; token: string; amount: string};
    /** Expiry, ms since epoch. */
    expire: number;
    /** Random hex, so two otherwise-identical orders have distinct hashes. */
    salt: string;
    /**
     * Domain separation (Low-1): the deployment this order is signed for. The
     * Varnir.Swap contract rejects an order whose domain does not match its own
     * $namespace and $contract, so a signature cannot be replayed against another
     * namespace or a different Swap deployment.
     */
    domain: {namespace: string; contract: string};
  };
  /** The maker's base64 signature over the order (as the contract verifies it). */
  sig: string;
  /** Hex SHA-256 of JSON.stringify(order) — matches the contract's Hash.getHash. */
  orderHash: string;
}

/**
 * One resting order as the matcher's browse endpoint (`GET /orders`) returns
 * it. `sig` is now INCLUDED by minigate's `/orders` — an order is a public
 * signed artifact (the contract, not the gateway, checks the signature), so
 * carrying it is not a new trust boundary, and `marketOrder` below needs it to
 * fill a chosen book row directly via `fillOrder`. It stays OPTIONAL in the
 * type so a client pointed at an older gateway (or a future endpoint that
 * omits it) still parses; `marketOrder` throws a distinct, clearly-worded
 * error in that case rather than misreporting "no liquidity". The existing
 * "Take" flow still fills by posting the row's mirror and letting the matcher
 * pair the two (as the Varnir phone app's takeRestingOrder does);
 * `marketOrder` is the direct-fill path.
 */
export interface OrderBookEntry {
  order: SignedOrder['order'];
  orderHash: string;
  receivedAt: number;
  /** The maker's signature over `order`. Included by current gateways; optional so an older gateway that omits it still parses (see above). */
  sig?: string;
}

/**
 * An order raised for approval instead of signed for the book (treasury
 * trading design 5.14): `proposeOrder`, or `placeOrder` when the order needs
 * a second key's approval. Nothing is on the book and nothing is held yet; a
 * key with stake 80 or more, other than this one, approves it with
 * `approveOrder(proposal)`, and the gateways then book it from the ledger.
 */
export interface AwaitingApprovalOrder extends SignedOrder {
  status: 'awaiting_approval';
  /** The proposal's stream id - what `approveOrder` and `voidOrderProposal` take. */
  proposal: string;
  /** The proposeOrder transaction's umid. */
  umid: string;
  /** When the proposal stops being approvable (24h), when the ledger said. */
  expiresAt: string | null;
}

/** What `placeOrder` did: posted the signed order to the book, or raised it for approval. */
export type PlacedOrder = (SignedOrder & {status: 'posted'}) | AwaitingApprovalOrder;

/** What `marketOrder` actually did — see its doc comment for the selection/slippage rules. */
export interface MarketOrderResult {
  /** The fill(s) submitted. v1 fills at most one resting order per call, so this holds 0 or 1 entries — see marketOrder's doc comment. */
  fills: {umid: string; orderHash: string}[];
  /** Raw smallest units of the `give` asset actually spent. */
  spentGive: string;
  /** Raw smallest units of `wantAsset` received, at the filled order's own exact rate. */
  receivedWant: string;
  /** Raw smallest units of `give.amount` left unspent because the chosen order's own capacity was smaller than the requested spend. `"0"` when fully filled. */
  unfilledGive: string;
}

export interface SendOptions {
  /**
   * The chain to send on. Give this OR `wallet` (exactly one is required; if
   * both are given they must agree). No wallet is needed: the money comes out
   * of this identity's ledger balance and, for an L1 withdrawal, the gateway
   * picks the signing pool wallet itself.
   */
  chain?: VarnirChainInput;
  /**
   * Legacy alternative to `chain`: only `wallet.chain` is used. Kept for
   * backwards compatibility; echoed back on the result's `wallet`.
   */
  wallet?: VarnirWallet;
  /**
   * The recipient: an L1 address, OR a Varnir identity id (64 lowercase hex,
   * `isIdentityId`) to settle straight on the ledger. Which path is actually
   * taken is decided by `settlement`, not by this field's shape alone - see
   * its doc comment.
   */
  to: string;
  /** Human decimal amount, e.g. '0.01'. Of the chain's native asset unless `token` is set. */
  amount: string | number;
  /**
   * The token's L1 contract address to withdraw, or omitted for the chain's
   * native asset. Resolved against the on-ledger registry for its decimals
   * exactly as `transferOnLedger` does, so a token the registry does not
   * describe is refused rather than scaled by a guess. A token send goes down
   * the contract's fee-bearing delegated branch (the gateway injects the token's
   * L1 contract + gas at signing time).
   */
  token?: string;
  /**
   * Idempotency handle (core-contract.md section 7). An absolute ms-since-epoch
   * expiry to stamp in place of the default `Date.now()` + TTL. Pass the SAME
   * value across a caller-level retry of the same logical send and the signed
   * bytes - and the umid - are identical, so the ledger dedupes the
   * resubmission instead of withdrawing twice. Omit for the default (a fresh
   * expiry each call); doing so does NOT change what existing callers sign.
   */
  expireAt?: number;
  /**
   * Which settlement path to use, default `'auto'`:
   *  - `'auto'`   settle on the ledger (no L1 gas) when `to` is a Varnir
   *               identity, or an address of a Varnir wallet whose owner can
   *               still be credited; otherwise fall back to the L1 path
   *               below. A lookup outage, or a wallet whose owner was
   *               recovered to a successor identity, also falls back here -
   *               `'auto'` never blocks a payment on the ledger route not
   *               being available.
   *  - `'l1'`     always withdraw over the chain, exactly as `send()` always
   *               did before this option existed. The address lookup is
   *               never even attempted.
   *  - `'ledger'` only ever settle on the ledger; refuse (VALIDATION,
   *               nothing sent) rather than fall back to L1, including on a
   *               lookup failure or a recovered-identity refusal.
   */
  settlement?: 'auto' | 'l1' | 'ledger';
  /**
   * Payment reference (invoice id, memo, schedule slot). Part of the ledger's
   * repeat-payment fingerprint: two sends that differ only in `ref` are
   * different payments. Any key may set it. 1-256 characters.
   */
  ref?: string;
  /**
   * Deliberately repeat an identical payment made in the last 10 minutes.
   * Only the stake-100 OWNER key may set this; any other key is refused
   * (`NOT_OWNER`, "Repeat override needs the owner key"). Omit otherwise.
   */
  repeat?: boolean;
  /**
   * How quickly an L1 withdrawal should go out. Applies only to L1
   * withdrawals; a send that settles on the ledger ignores it.
   *
   *  - `'economy'`  out within 24 hours. The default when omitted.
   *  - `'standard'` out within an hour.
   *  - `'instant'`  out straight away, on its own.
   *
   * Payout speeds are not built on the network yet: every withdrawal still
   * goes out immediately and is charged at the Standard rate. The choice is
   * recorded for when batching ships - see `VarnirTransfer.speed` and
   * `VarnirTransfer.speedRecorded` for what the result says about it.
   *
   * Not part of the signed transaction: it never changes the `$tx`, the umid
   * or the repeat-payment fingerprint. An explicit speed is recorded with
   * Varnir's API in a separate request after the withdrawal is accepted.
   *
   * An unknown value throws `VarnirError('VALIDATION', ...)` before anything
   * is sent, whichever route the send would have taken.
   */
  speed?: PayoutSpeed;
  /**
   * OPTIONAL, HIGHLY RECOMMENDED: the most tenancy fee a send that settles
   * on the ledger may carry, in the asset's smallest unit (the fee the user
   * was shown): no cap, it processes (refused if the fee is above 3% of the amount,
   * refused right after a fee rise); fee <= cap, it processes; fee > cap, it
   * fails. See `LedgerTransferOptions.maxTenantFee`. A member of a
   * tenancy is tagged automatically there (`LedgerTransferOptions.tenant`).
   * An L1 withdrawal by a member names its shard too (W2, member-paid) and
   * signs this as the bound on the tenancy's `withdrawal` fee, which differs
   * from its `transfer` fee: quote both with `quoteTenantFee` and pass the
   * one for the route the send takes (pin `settlement`), or the larger when
   * the route is not known. A cap below the fee quoted at build time is
   * refused before signing (VALIDATION) on either route.
   */
  maxTenantFee?: string;
  /**
   * OPTIONAL: a bound for an L1 withdrawal ONLY (W2), in the asset's smallest unit (a whole-number string): signed as
   * the member's `maxFee` on the L1 path exactly as `maxTenantFee` is there (and taking its place when both are given),
   * and IGNORED on every route that settles on the ledger, so it can never produce the tagged (capped) transfer form,
   * which the ledger charges even before the tag-free switch-on. For a caller that does not know which route `auto`
   * will take: pass the `withdrawal` fee `quoteTenantFee` quoted. A sender that is not a member ignores it. Not a
   * whole-number string: VALIDATION before anything is sent; below the fee quoted at build time: VALIDATION, nothing
   * signed.
   */
  maxWithdrawalTenantFee?: string;
}

/** What an L1 withdrawal gets when `SendOptions.speed` is omitted. */
const DEFAULT_PAYOUT_SPEED: PayoutSpeed = 'economy';

/**
 * The route tag the scanner's `POST /api/withdrawals/speed` verifies
 * (the scanner's send-speed.ts's WITHDRAWAL_SPEED_ROUTE_TAG). A
 * fixed literal, like every other signed route's, never derived from a URL.
 */
const WITHDRAWAL_SPEED_ROUTE_TAG = 'POST /api/withdrawals/speed';

/** Per-attempt timeout on the speed record, so a hung API cannot hang `send()`. */
const WITHDRAWAL_SPEED_TIMEOUT_MS = 10_000;

/** `SendOptions.speed`, checked: undefined stays undefined, anything not in `PAYOUT_SPEEDS` is refused. */
function validatePayoutSpeed(speed: unknown): PayoutSpeed | undefined {
  if (speed === undefined) return undefined;
  if (typeof speed === 'string' && (PAYOUT_SPEEDS as readonly string[]).includes(speed)) {
    return speed as PayoutSpeed;
  }
  throw new VarnirError(
    'VALIDATION',
    `speed must be one of: ${PAYOUT_SPEEDS.join(', ')} (got ${JSON.stringify(speed)}). Nothing was sent.`,
  );
}

/**
 * What a key added to an identity is allowed to do.
 *
 * These are ledger authority stakes and labels, not permission strings
 * checked by a server: Varnir.Keys writes them onto the identity's
 * authorities, and Varnir.CryptoTransfer reads them when deciding whether a
 * send executes. Nothing off-chain can grant, forge or bypass one - which is
 * what makes this safe to hand to software you would not trust with the owner
 * key.
 *
 * - `proposer`  stake 0. Raises transfers, which are recorded as proposals
 *               rather than executed. Cannot confirm anything.
 * - `verifier`  stake 80, labelled verifier. Confirms other keys' proposals
 *               and nothing else - its own sends are refused outright.
 * - `dual`      stake 80, labelled treasury. Both: raises transfers AND
 *               confirms them - but never the one it raised.
 * - `readonly`  stake 0, labelled read. Reads only; rejected by every write
 *               path. The gates match on the LABEL - stake is consensus
 *               weight only - and keep a stake-9000 check alongside it so
 *               keys added before the renumbering stay read-only.
 *
 * NO ROLE MAY CONFIRM ITS OWN PROPOSAL. That is enforced by key hash rather
 * than by role, so it holds however the keys are arranged. `dual` is what
 * makes a peer arrangement possible - two services each holding one, each
 * able to spend with the other's agreement and nobody privileged above them -
 * while `proposer` + `verifier` is the asymmetric shape, one side only asking
 * and the other only answering.
 *
 * The identity's original onboarding key is stake 100 and is not in this
 * list. It is the one key that sends unilaterally and the only one that can
 * add or remove others, and there is no way to mint a second: a key added
 * without a role becomes a `proposer`, never an owner.
 */
export type KeyRole = 'offledger' | 'proposer' | 'verifier' | 'dual' | 'readonly';

/** One asset's rule, keyed in `SpendPolicy.rules` by `"<network>:<token>"`. Raw on-chain-unit strings. */
export interface AssetRule {
  /** Raw units; omit = no per-tx ceiling. */
  perTxMax?: string;
  /** Raw units spendable per rolling window; omit = no cap. */
  periodCap?: string;
  /** Rolling window length in ms; REQUIRED iff `periodCap` is set. */
  windowMs?: number;
  /**
   * Raw units; spends over this route to co-sign. `'-1'` = never require.
   *
   * THIS is where a co-sign threshold belongs, not `SpendPolicy.coSignOver`.
   * Amounts are raw units, so a threshold only means anything next to the
   * asset whose decimals it is denominated in: `'1000000'` is 1 TRX (6dp) AND
   * 0.000000000001 ETH (18dp) at the same time. The top-level field compares
   * one integer against every asset, so it can only be right for one of them -
   * set it for TRX and every ETH transfer is held; set it for ETH and no TRX
   * transfer ever is.
   *
   * A single global threshold cannot be fixed, only relocated: comparing
   * across assets needs a common denominator, which means value, which means a
   * price oracle - and an oracle on a consensus path turns a price
   * disagreement between nodes into a fork rather than a mispricing.
   *
   * Varnir.CryptoTransfer reads this in preference to the top-level value, and
   * "present" means `!= null` - so a per-asset `'-1'` exempts one asset from an
   * otherwise-armed policy, which the top-level field alone cannot express.
   */
  coSignOver?: string;
}
export interface SpendPolicy {
  version: 1;
  /**
   * DEPRECATED, scale-ambiguous. Prefer `AssetRule.coSignOver` - see its doc
   * comment for why a global threshold cannot be correct across assets.
   *
   * Raw units; spends over this route to co-sign. `'-1'` = never require.
   * Retained because policies written against 0.2.0 carry it, and
   * Varnir.CryptoTransfer still falls back to it when the matched asset rule
   * has no `coSignOver` of its own. It is only unambiguous for a policy
   * governing a single asset.
   */
  coSignOver?: string;
  /** Per-asset caps, keyed '<network>:<token>' e.g. 'TRX-NILE:#native'. */
  rules?: Record<string, AssetRule>;
  /** Recipient allowlist (identity or address). empty/absent = no restriction. */
  recipients?: string[];
  /** true = only assets present in `rules` may be moved (rules doubles as the allowlist). */
  assetsAllowlisted?: boolean;
}

/** Off-ledger REST permission scopes - same vocabulary as ApiKeyPermission today. */
export type KeyScope = ApiKeyPermission | (string & {});
export type KeyScopes = KeyScope[];

/** The `version:1` restrictions slot a key carries on the ledger. */
export interface KeyRestrictions {
  version: 1;
  scopes?: KeyScopes;
  policy?: SpendPolicy;
}

export interface AddKeyOptions {
  /** The new key's public half, compressed secp256k1 hex - `VarnirClient.generateKey().publicKeyHex`. */
  publicKeyHex: string;
  role: KeyRole;
  /** Optional assertion: if given, must equal the type inferred from publicKeyHex, else VALIDATION. */
  type?: VarnirKeyType;
  /** Off-ledger REST scopes. Written into restrictions.scopes. */
  scopes?: KeyScopes;
  /**
   * On-ledger spend policy. Written into restrictions.policy (any signing role; also allowed on offledger).
   * A policy on a `role: 'offledger'` key is stored but INERT: the money contracts refuse offledger keys
   * any fund movement regardless of policy, so no contract path ever reads or enforces it there. Allowed
   * anyway for forward-compat and uniform storage, not because it does anything.
   */
  policy?: SpendPolicy;
  /**
   * `verifier` and `dual` only: when approval becomes required. `'0'` (the default)
   * requires it for every send, `'-1'` never does, and any other raw
   * smallest-unit amount requires it above that. An object keyed
   * `'<network>.<token>'` sets it per asset - `{'TRX-NILE.#native': '0'}`.
   *
   * Setting this is what arms the control: until an identity carries a key
   * that can confirm, a proposer's send is not diverted, it simply fails.
   */
  approvalThreshold?: string | Record<string, string>;
  /**
   * A lifetime for this key: the ABSOLUTE ISO 8601 instant it stops being
   * able to sign, with an explicit zone - `'2027-01-01T00:00:00Z'`. NOT a
   * TTL, and not a duration. A zone-less value is refused, because
   * `new Date()` would read it as each node's LOCAL time.
   *
   * Enforced by the ledger engine itself (Activeledger 4.8.0+), not by any
   * Varnir contract: an expired authority is filtered out before any
   * signature is checked, so every contract gets the control for free and a
   * lapsed key fails with `EXPIRED`, not `NOT_OWNER`. Read it back, with a
   * computed `isExpired`, from `listLedgerKeys()`.
   *
   * OMITTING THIS MEANS THE KEY NEVER EXPIRES. That is the engine's rule, and
   * it is the opposite of a treasury proposal's `expiresAt` (where a missing
   * value reads as already expired) - see `TransferProposal.expiresAt`.
   *
   * Two things cannot carry one, refused here and again by Varnir.Keys:
   *  - The identity's own stake-100 OWNER key. It is the recovery path; once
   *    it lapses nothing can re-key the identity, because re-keying is itself
   *    owner-signed.
   *  - The identity's LAST key with no expiry. A stream must always keep at
   *    least one authority with no `expire` FIELD AT ALL - a far-future
   *    expiry does not satisfy this - or the whole identity locks itself out
   *    on a timer. The engine refuses it too, but names no key when it does.
   */
  expire?: string;
}

export interface CreateInvoiceNewWallets {
  /** One chain per new wallet, e.g. `['sep', 'niles']`. Each gets a wallet nobody has paid into before. */
  chains: VarnirChainInput[];
  /**
   * The kind of key the new wallets use: only 'standard' (the default). The
   * ledger refuses an Advanced ('mpc-tss') invoice wallet, so the type leaves
   * it out, and a JavaScript caller passing it anyway is refused before any
   * wallet is claimed.
   */
  keyMethod?: 'standard';
  /** For a tenant member: names its tenant, as `GetWalletOptions.memberOf` does. Optional. */
  memberOf?: WalletMemberOf;
}

/** createScannerInvoice: the old scanner-only invoice (a database row, nothing on the ledger). */
export interface CreateScannerInvoiceOptions {
  /**
   * One or more of this identity's own wallets. A payment into any of them
   * settles the invoice. Give either this or `newWallets`, not both.
   */
  wallets?: VarnirWallet[] | string[];
  /**
   * Give this invoice its own brand-new wallets instead of existing ones: one
   * per chain listed, claimed and assigned to this identity first (exactly as
   * `createWallet` does), then used for this invoice only. Because a wallet
   * payment only ever matches that wallet's invoices, two open invoices for
   * the same amount never get mixed up - the payer always sends the exact
   * amount, and nobody has to tell 100 from 99.9.
   *
   * Each one costs the invoice-wallet price in credits: the Standard wallet
   * price plus the Economy weight of one payout of the invoice's currency on
   * its chain, less your plan's discount. It is never your free sign-up
   * wallet. The wallets are permanently yours and stay paid for even if the
   * invoice itself is then refused (for example by the pending-invoices
   * cap). With `currency: 'native'` only one chain is allowed, since a
   * native coin belongs to one network.
   */
  newWallets?: CreateInvoiceNewWallets;
  name: string;
  /** Human decimal amount, as a string. */
  amount: string;
  /** 'native' (the default) or 'USDT'. */
  currency?: 'native' | 'USDT';
  description?: string;
  /** Your own id for this invoice. Must be unique across your invoices. */
  reference?: string;
  /** HTTPS endpoint to be called when the invoice is paid. */
  callbackUrl?: string;
}

function toHex(bytes: Uint8Array): string {
  let out = '';
  for (const byte of bytes) out += byte.toString(16).padStart(2, '0');
  return `0x${out}`;
}

/**
 * Approval thresholds go to the ledger as strings.
 *
 * Varnir.Keys gates the whole write on `if ($i.owner.treasury)`, so a
 * numeric `0` - the natural way to write "approve everything" - is falsy
 * and silently writes nothing, leaving the identity ungated. Coercing here
 * means the obvious call does the obvious thing.
 */
function normaliseThreshold(threshold: string | Record<string, string>): string | Record<string, string> {
  if (typeof threshold === 'object') {
    return Object.fromEntries(Object.entries(threshold).map(([key, value]) => [key, String(value)]));
  }
  return String(threshold);
}

/**
 * An L1 contract address as the registry and the L2 partition key store it:
 * lowercase, no 0x (EVM) or 41 (Tron hex) prefix. Mirrors minigate's own
 * normalisation - if the two ever disagreed, every deposit of that token
 * would miss its registry entry in silence.
 */
export function normaliseTokenAddress(address: string): string {
  let normalised = address.trim().toLowerCase();
  if (normalised.startsWith('0x')) normalised = normalised.slice(2);
  else if (normalised.startsWith('41') && normalised.length === 42) normalised = normalised.slice(2);
  return normalised;
}

/**
 * A caller's token address as the registry keys it on `network`. The registry keys a Tron token by its hex address
 * without the 41 prefix, not base58, so on a Tron network a `T…` address is decoded (base58check, 21 bytes, version
 * 0x41) to that form; a bad checksum or version is refused (VALIDATION). A Tron address on any other network is
 * refused too, never decoded. Both refusals come before any registry read and before anything is signed. Every
 * other spelling goes through normaliseTokenAddress unchanged, so EVM handling is as before.
 */
function registryTokenKey(network: string, token: string): string {
  const text = token.trim();
  const facts = tryNetworkFacts(network);
  if (facts?.family === 'tron' && /^T[1-9A-HJ-NP-Za-km-z]+$/.test(text)) {
    let payload: Uint8Array | null;
    try {
      payload = base58checkDecode(text);
    } catch {
      payload = null;
    }
    if (!payload || payload.length !== 21 || payload[0] !== 0x41) {
      throw new VarnirError('VALIDATION', `${token} is not a valid Tron address.`);
    }
    return bytesToHex(payload.slice(1));
  }
  if (facts?.family !== 'tron' && /^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(text)) {
    throw new VarnirError('VALIDATION', `${token}: a Tron address is not a token on ${facts?.canonical ?? network}.`);
  }
  return normaliseTokenAddress(token);
}

/**
 * Whether `value` is a Varnir identity id - exactly 64 lowercase hex
 * characters, no `0x` - as opposed to an L1 address. `send()` uses this to
 * decide whether `to` names an identity directly (settle on the ledger, no
 * lookup needed) or might instead be an address of a Varnir wallet (needs
 * `GET /wallets/by-address/...` to find out).
 */
export function isIdentityId(value: string): boolean {
  return /^[0-9a-f]{64}$/.test(value);
}

/**
 * Whether `error` is `gatewayGet` reporting an HTTP 404 - "not a Varnir
 * address" for `send()`'s routing lookup, as opposed to any other failure
 * (a genuine outage, a timeout, a 5xx). See `GatewayHttpError`.
 */
function isNotFound(error: unknown): boolean {
  return error instanceof GatewayHttpError && error.status === 404;
}

/**
 * Re-exported from `./pq-keys` (where it now handles post-quantum keys too),
 * kept on this module's public surface because the package barrel and existing
 * consumers import it from here. For a secp256k1 key it still returns the exact
 * '0x' + 66-lowercase-hex string `@varnir/signing` produces - the format
 * matters beyond cosmetics: the onboard contract hashes this literal string to
 * name the identity stream, so a differently-cased or unprefixed rendering of
 * the same key onboards to a *different* identity.
 */
export {publicKeyForPrivateKey};

interface PregenClaim {
  id?: string;
  address?: string;
  network?: string;
  symbol?: string;
  key_method?: KeyMethod;
  error?: string;
}

interface IndexedWalletRow {
  id: string;
  network: string;
  symbol: string;
  address: string;
  key_method: KeyMethod;
  /** When the ledger froze the wallet's key (ms), or null/absent; the scanner's and gateway's `frozen_at`. */
  frozen_at?: number | null;
  /** When the ledger retired the wallet's key (ms), or null/absent; the scanner's `retired_at`. */
  retired_at?: number | null;
}

interface StreamDoc {
  layer2?: Record<string, Record<string, {balance?: string}>>;
  /** Approved orders' holds (Varnir.Swap approveOrder), keyed by order hash. */
  orderHold?: Record<string, {network?: string; token?: string; amount?: string}>;
  /** Set on a recovered identity: its state, holds included, now lives there. */
  recoveredTo?: string;
}

export class VarnirClient {
  readonly network: VarnirNetwork;
  readonly config: VarnirNetworkConfig;
  readonly identity: string;
  /** null when this client was built from an `apiKey` only - see `privateKeyHex`'s own note on `VarnirClientOptions`. */
  readonly publicKeyHex: string | null;

  /** null when this client was built from an `apiKey` only. Any method that needs this calls `requireLedgerKey` first, which throws a clear error rather than reading `null`. */
  private readonly privateKeyHex: string | null;
  /**
   * Set only when a caller deliberately attached a separate key (`useApiKey`,
   * or the `apiKey` constructor option) - null otherwise, in which case
   * `signingKeyForApi` signs with the onboarding key instead. Never persisted.
   */
  private apiKey: KeyPairHex | null = null;

  /** See VarnirClientOptions.strictReservedGuard. Default false (best-effort). */
  private readonly strictReservedGuard: boolean;
  private readonly nodeReadQuorum: number;
  private readonly nodeReadGatewayFallback: boolean;
  private readonly allowSingleNodeInvoiceReads: boolean;
  private readonly allowSingleNodeRecoveryReads: boolean;
  /** Invoices on the ledger (ledger-invoices.ts). Its host calls back into this client at call time. */
  private readonly ledgerInvoices: LedgerInvoices;
  /**
   * Holds this client's own sends came back with, by umid - so
   * `waitForTransfer(umid)` can tell a held payment from a slow one without
   * a read of its own. Only ever filled by a send that reported a hold, so it
   * stays empty (and waitForTransfer unchanged) while the contract's hold is
   * switched off.
   *
   * Bounded, for a long-running client: an entry goes when waitForTransfer
   * sees its hold released, when the hold is cancelled through this client,
   * once it is older than a hold lasts (HOLD_MS: the hold has ended by then),
   * and oldest first past KNOWN_HOLDS_CAP. Insertion order is age order.
   * `knownHoldUmids` maps a hold id back to its umid, so forgetting one is a
   * direct lookup.
   */
  private readonly knownHolds = new Map<string, {hold: TransferHold; at: number}>();
  private readonly knownHoldUmids = new Map<string, string>();
  private static readonly KNOWN_HOLDS_CAP = 1_000;
  /**
   * Prediction markets (markets.ts; the markets SDK design): a tenant's markets and their status,
   * the book, positions, and a trader's orders, cancel, mint, merge, redeem, dispute and a resolver's vote, all
   * signed with this identity's own key.
   */
  readonly markets: VarnirMarkets;

  constructor(options: VarnirClientOptions) {
    if (!options.privateKeyHex && !options.apiKey) {
      throw new Error('Either privateKeyHex (the identity\'s own onboarding key) or apiKey (an offledger authority on it, for Varnir\'s own API only) is required.');
    }
    if (!options.identity) throw new Error('identity is required - see VarnirClient.onboard to create one.');
    this.network = options.network ?? 'testnet';
    this.config = resolveNetwork(this.network, options.endpoints);
    this.privateKeyHex = options.privateKeyHex ?? null;
    this.publicKeyHex = options.privateKeyHex ? publicKeyForPrivateKey(options.privateKeyHex) : null;
    this.identity = options.identity;
    this.apiKey = options.apiKey ?? null;
    this.strictReservedGuard = options.strictReservedGuard ?? false;
    this.nodeReadQuorum = options.nodeReadQuorum ?? DEFAULT_NODE_READ_QUORUM;
    if (!Number.isInteger(this.nodeReadQuorum) || this.nodeReadQuorum < 1) {
      throw new Error(`nodeReadQuorum must be a whole number of at least 1 (1 = one node, 2 or more = that many nodes must agree); got ${String(options.nodeReadQuorum)}.`);
    }
    this.nodeReadGatewayFallback = options.nodeReadGatewayFallback ?? false;
    this.allowSingleNodeInvoiceReads = options.allowSingleNodeInvoiceReads === true;
    this.allowSingleNodeRecoveryReads = options.allowSingleNodeRecoveryReads === true;
    const client = this;
    this.ledgerInvoices = new LedgerInvoices({
      identity: this.identity,
      config: this.config,
      nodeReadQuorum: this.nodeReadQuorum,
      allowSingleNodeInvoiceReads: this.allowSingleNodeInvoiceReads,
      hasOwnerKey: () => client.privateKeyHex !== null,
      read: (ids, quorum) => client.invoiceNodeRead(ids, quorum),
      sign: (tx) => ({$sigs: {[client.identity]: signPayload(tx, client.requireLedgerKey('createInvoice'))}, $tx: tx}),
      send: (entry, entryLabel) => client.invoiceSend(entry, entryLabel),
      listWallets: () => client.listWallets(),
      createWallet: (chain, keyMethod) => client.createWallet(chain, {keyMethod}),
      apiPost: (path, routeTag, body) => client.invoiceApiPost(path, routeTag, body),
      registryTokenKey,
      tagFreeFeesOn: (fresh) => client.readTagFreeFeesOn({fresh}),
      signingKey: async (publicKeyHex?: string) => {
        const own = onWirePublicKey(publicKeyHex ?? client.requireLedgerKeyPublic('payInvoice')).publicKey;
        const key = (await client.listLedgerKeys()).find((k) => samePublicKey(k.publicKey, own));
        // The hash Varnir.Keys keeps the key's restrictions under (keyHashHex's fallback): its policy is then read from
        // the agreed read of the identity, where the contract reads it.
        return key ? {stake: key.stake, hash: bytesToHex(sha256(utf8ToBytes(key.publicKey))), policy: key.policy} : null;
      },
    });
    this.markets = new VarnirMarkets({
      config: this.config,
      identity: this.identity,
      publicKeyHex: this.publicKeyHex,
      sign: (payload, action) => signPayload(payload, this.requireLedgerKey(action)),
      signMessage: (text, action) => signMessage(text, this.requireLedgerKey(action)),
      nodeReadQuorum: this.nodeReadQuorum,
    });
  }

  /** `this.privateKeyHex`, or a clear error naming what needed it - see `VarnirClientOptions.privateKeyHex`'s own note on why a client can legitimately not have one. */
  private requireLedgerKey(action: string): string {
    if (!this.privateKeyHex) {
      throw new Error(
        `${action} signs a real ledger transaction, which needs this identity's own onboarding key - this client was built with an API key only (see VarnirClientOptions.apiKey), which can never do that by design. Construct with privateKeyHex instead.`,
      );
    }
    return this.privateKeyHex;
  }

  /**
   * A brand-new key pair, with no recovery phrase behind it. Defaults to
   * post-quantum `falcon-512` (Activeledger 4.7); pass `'ml-dsa-65'` for the
   * finalised-standard alternative, or `'secp256k1'` for a classical key.
   *
   * The strings it returns are Varnir's own encoding (see `./pq-keys`): a
   * secp256k1 key stays plain '0x'-hex exactly as before, a post-quantum key
   * is tagged with its type. Feed `privateKeyHex` straight to `onboard`.
   *
   * Fine for a server-side integration that will store the material itself;
   * for a classical key a human has to be able to recover, use
   * `@varnir/chain-client/keys`'s `generateRecoveryPhrase` +
   * `derivePrivateKeyFromPhrase` instead, so there is a 12-word backup (that
   * BIP39 path is secp256k1-only).
   */
  static generateKey(type: VarnirKeyType = 'falcon-512'): KeyPairHex {
    return generateKeyPair(type);
  }

  /**
   * The identity a given public key onboards to, computed locally.
   *
   * Mirrors Activeledger's Activity stream naming exactly: sha256(publicKey +
   * streamName), where the name is the literal string the onboard contract
   * passes to newActivityStream and `publicKey` is the ON-WIRE public key -
   * the untagged value that goes in the transaction `$i` input. For a
   * post-quantum key that is the plain base64 half (the type tag is stripped
   * here via `onWirePublicKey`); for secp256k1 it is the '0x'-hex string,
   * unchanged. Deterministic, so the same key always resolves to the same
   * identity - which is what makes onboarding idempotent and recovery a pure
   * local computation.
   */
  static computeIdentity(publicKeyHex: string): string {
    const {publicKey} = onWirePublicKey(publicKeyHex);
    const hash = sha256(new TextEncoder().encode(publicKey + IDENTITY_STREAM_NAME));
    return Array.from(hash, (b) => b.toString(16).padStart(2, '0')).join('');
  }

  /**
   * Puts a key on the ledger and hands back a client for the identity it
   * created. Safe to call again with the same key: the identity id is
   * computable without a transaction, so an already-onboarded key skips
   * submitting one at all.
   */
  static async onboard(options: OnboardOptions): Promise<VarnirClient> {
    const network = options.network ?? 'testnet';
    const config = resolveNetwork(network, options.endpoints);
    // Derive the public key first (secp256k1 computes it from the private key;
    // post-quantum extracts the half carried in the tagged private string),
    // then strip the tag to the untagged public key + its type - exactly as
    // SDK 2.1.0's TransactionHandler.buildOnboardKeyTx puts them in the `$i`
    // input: a plain base64 key for post-quantum types, '0x'-hex for secp256k1.
    const {type, publicKey} = onWirePublicKey(publicKeyForPrivateKey(options.privateKeyHex));
    const computedIdentity = VarnirClient.computeIdentity(publicKey);

    const build = (identity: string) =>
      new VarnirClient({network, privateKeyHex: options.privateKeyHex, identity, endpoints: options.endpoints});

    const existing = await identityExistsOn(config, computedIdentity);
    if (existing) return build(computedIdentity);

    const tx = {
      // Nothing on the ledger vouches for this key yet, so the transaction
      // carries the public key inline and signs for itself.
      $selfsign: true,
      $sigs: {} as Record<string, string>,
      $tx: {
        $contract: contractRef(config.contracts.onboard),
        $namespace: config.namespace,
        $i: {otk: {publicKey, type}},
      },
    };
    // Time-bound and make the tx unique BEFORE signing - see stampExpiry.
    stampExpiry(tx.$tx as {$expire?: number});
    // Signed by key type: secp256k1 through manual-sign (unchanged), falcon-512
    // / ml-dsa-65 through the SDK's own Workers-safe crypto provider - so the
    // 4.7 nodes verify a post-quantum self-sign the same way they would an
    // SDK-built one.
    tx.$sigs.otk = signPayload(tx.$tx, options.privateKeyHex);

    try {
      const response = await sendToAnyNode(config.ledgerNodes, tx);
      const identity = response.$streams?.new?.[0]?.id;
      if (!identity) throw new Error('Onboarding succeeded but the ledger returned no identity.');
      return build(identity);
    } catch (error) {
      // The key was onboarded between the exists check above and this
      // submission - rare, but the collision is real and its answer is just the
      // computed id. The ledger's "Deterministic Stream Name Exists" rejection
      // classifies to ALREADY_SETTLED (see errors.ts's classifyRejectionMessage
      // deviation note): onboarding is single-use and, once done, terminal.
      if (error instanceof VarnirError && error.code === 'ALREADY_SETTLED') {
        return build(computedIdentity);
      }
      // Onboarding the same key again returns the identity it already made.
      markRepeatSafe(error);
      throw error;
    }
  }

  /**
   * Does an identity exist on the ledger? A ground-truth read of the
   * ledger's own document store via a gateway, not of any index or cache.
   * Defaults to this client's own identity.
   */
  async identityExists(identity: string = this.identity): Promise<boolean> {
    return identityExistsOn(this.config, identity);
  }

  /** The identity's raw ledger stream document, exactly as stored. Consensus state - no key material is or ever will be in here. */
  async getIdentityStream(): Promise<Record<string, unknown>> {
    return gatewayGet<Record<string, unknown>>(
      this.config.gateways,
      `/console/stream/${encodeURIComponent(this.identity)}`,
    );
  }

  /**
   * Every token this network credits, from the on-ledger registry.
   *
   * The registry replaces what used to be four hardcoded maps that disagreed
   * about the key - minigate and l1-relay each held contract-address maps,
   * the transfer contract mapped symbols back to addresses, and this SDK
   * carried its own symbol-to-decimals table. Adding a token was a release.
   *
   * Read straight off the stream rather than through an index, so it is
   * consensus state and not a cache that can drift from what the deposit
   * detector is actually using.
   */
  async listTokens(): Promise<VarnirToken[]> {
    const stream = this.requireTokenRegistry('listTokens');
    assertReadableStreamId(stream);
    const doc = await gatewayGet<{
      tokens?: Record<string, Record<string, Partial<VarnirToken>>>;
    }>(this.config.gateways, `/console/stream/${encodeURIComponent(stream)}`);

    const tokens: VarnirToken[] = [];
    for (const [network, entries] of Object.entries(doc?.tokens ?? {})) {
      for (const [address, meta] of Object.entries(entries)) {
        tokens.push({
          network,
          address,
          symbol: meta.symbol ?? address,
          decimals: typeof meta.decimals === 'number' ? meta.decimals : 0,
          chargeable: meta.chargeable === true,
          // Absent means enabled: entries written before the field existed
          // are live tokens, and defaulting them off would stop crediting
          // deposits that are already arriving.
          enabled: meta.enabled !== false,
        });
      }
    }
    return tokens;
  }

  /**
   * One token by network and contract address, or null if this network does
   * not credit it. Address matching is case-insensitive and tolerates an 0x
   * or Tron 41 prefix, since callers get addresses from chain data in every
   * spelling. On a Tron network a base58 `T…` address is decoded to the
   * registry's hex form; one with a bad checksum throws VALIDATION.
   */
  async getToken(network: string, address: string): Promise<VarnirToken | null> {
    const wanted = registryTokenKey(network, address);
    const match = (await this.listTokens()).find(
      (token) =>
        token.network.toLowerCase() === network.toLowerCase() &&
        normaliseTokenAddress(token.address) === wanted,
    );
    return match ?? null;
  }

  /** The registry stream id, or a clear error naming what to set. */
  private requireTokenRegistry(action: string): string {
    const stream = this.config.tokenRegistryStream;
    if (!stream) {
      throw new Error(
        `${action} needs the token registry stream id, which this network's config does not carry. ` +
          `Pass it as endpoints.tokenRegistryStream when constructing the client.`,
      );
    }
    return stream;
  }

  /** Every wallet currently assigned to this identity. */
  async listWallets(): Promise<VarnirWallet[]> {
    // Own-wallet ONLY, by design (this is how every SDK's listWallets must be
    // read - "my wallets", never someone else's, see the class doc and
    // listTransactions, which is the only one that grew an identity override).
    // The transport is gatewayGet to STILL be scanner-independent in
    // the same trusted shape listTransactions uses: minigate serves
    // /users/{identity}/wallets scanner-first with a durable WalletIndexStore
    // fallback (the minigate's routes.ts + wallet-index-store.ts), so this
    // keeps answering the identity's own wallets even when the scanner is
    // down. Pure transport swap of the old apiGet(scanner) -> gatewayGet, no
    // identity override, no new params, yes/no on the durable store.
    const rows = await gatewayGet<IndexedWalletRow[]>(
      this.config.gateways,
      `/users/${encodeURIComponent(this.identity)}/wallets`,
    );
    const wallets: VarnirWallet[] = [];
    for (const row of rows) {
      // A frozen or retired wallet's address must not be paid (a review
      // finding): a frozen key signs only its sweep, so a payment there is
      // held rather than credited, and a retired one is leaving the pool. Left
      // out, so walletFor/receive and invoices pick the wallet that replaced
      // it (or claim a fresh one).
      if (row.frozen_at || row.retired_at) continue;
      const chain = knownChain(row.network);
      if (chain) wallets.push(toWallet(row.id, row.address, chain, row.key_method));
    }
    return wallets;
  }

  /**
   * This identity's wallet on a chain - the existing one if it already has
   * one, a freshly claimed and assigned one if not. The usual entry point:
   * calling it repeatedly is safe and cheap.
   */
  async getWallet(chain: VarnirChainInput, options?: GetWalletOptions): Promise<VarnirWallet> {
    const existing = (await this.listWallets()).find((wallet) => wallet.chain === chain);
    if (existing) return existing;
    return this.createWallet(chain, options);
  }

  /**
   * Claims a pregenerated L1 wallet from the pool and assigns it to this
   * identity on-chain - the two halves that used to be a caller's problem,
   * in one call.
   *
   * The gateway only hands out which wallet is currently free; it never
   * signs the assignment. Ownership is established by a Varnir.AssignOwner
   * transaction signed with this identity's own key, so nothing
   * server-side decides who owns what. AssignOwner's own vote() rejects an
   * already-owned wallet, which makes a race against another caller
   * claiming the same id surface as an error to retry rather than needing
   * any reservation layer.
   */
  async createWallet(chain: VarnirChainInput, options?: GetWalletOptions): Promise<VarnirWallet> {
    const [wallet] = await this.claimAndAssign([{chain, keyMethod: options?.keyMethod ?? 'standard'}], options?.memberOf);
    if (options?.waitForIndex !== false) {
      await this.waitForWalletIndex([wallet!.id], options?.indexTimeoutMs);
    }
    return wallet!;
  }

  /**
   * Claims one pool wallet per spec and assigns them all to this identity in
   * ONE AssignOwner transaction (the contract assigns every `$o` stream), so
   * several wallets cost one ledger round and lock this identity once rather
   * than once per wallet.
   *
   * Read-after-write (v5 audit §4.2 #3), tolerates lag: a gateway marks a
   * pool wallet assigned only when the AssignOwner event reaches it, so a
   * claim can pick one another caller just took. The contract refuses the
   * whole transaction ("Key already assigned"); nothing is assigned twice.
   * The gateway leases a wallet it hands out, so claiming again gets a
   * different one: that refusal is retried with fresh claims.
   */
  private async claimAndAssign(
    specs: {chain: VarnirChainInput; keyMethod: KeyMethod; invoice?: {asset: 'native' | 'token'}}[],
    memberOf?: WalletMemberOf,
  ): Promise<VarnirWallet[]> {
    // A tenant member names its tenant read-only ($r never locks a stream): see WalletMemberOf.
    // Checked before any wallet is claimed.
    const reads: Record<string, string> = {};
    if (memberOf) {
      const hex = /^[0-9a-f]{64}$/;
      if (typeof memberOf.master !== 'string' || !hex.test(memberOf.master)) throw new Error('memberOf.master must be the tenant master stream id (64 lower-case hex).');
      if (memberOf.parent !== undefined && (typeof memberOf.parent !== 'string' || !hex.test(memberOf.parent))) throw new Error('memberOf.parent must be the parent master stream id (64 lower-case hex).');
      reads.memberOf = memberOf.master;
      if (memberOf.parent) reads.memberParent = memberOf.parent;
    }
    const attempts = 3;
    for (let attempt = 1; ; attempt++) {
      const claims: (PregenClaim & {id: string; address: string})[] = [];
      for (const spec of specs) {
        claims.push(await this.claimFromAnyGateway(spec.chain, chainConfig(spec.chain).poolSymbol, spec.keyMethod));
      }
      // One wallet keeps the original `wallet` label; more get wallet2, wallet3...
      // `invoice` marks a single-use invoice wallet: AssignOwner charges it the invoice-wallet price.
      const outputs: Record<string, {$stream: string; invoice?: {asset: 'native' | 'token'}}> = {};
      claims.forEach((claim, i) => {
        const invoice = specs[i]!.invoice;
        outputs[i === 0 ? 'wallet' : `wallet${i + 1}`] = {$stream: claim.id, ...(invoice ? {invoice} : {})};
      });
      const tx = {
        $sigs: {} as Record<string, string>,
        $tx: {
          $contract: contractRef(this.config.contracts.assignOwner),
          $namespace: this.config.namespace,
          // The owner is an INPUT, not an output - AssignOwner's vote() reads
          // $i.owner, so the owner's own signature is what authorises this.
          $i: {owner: {$stream: this.identity, personal: true}},
          $o: outputs,
          ...(memberOf ? {$r: reads} : {}),
        },
      };
      // Keyed by the STREAM ID being signed for, not by the $i object key.
      // Keying it 'owner' fails with a real "Input Signature Incorrect".
      // Time-bound and make the tx unique BEFORE signing - see stampExpiry.
      stampExpiry(tx.$tx as {$expire?: number});
      tx.$sigs[this.identity] = signPayload(tx.$tx, this.requireLedgerKey('createWallet'));
      try {
        await sendToAnyNode(this.config.ledgerNodes, tx);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (attempt < attempts && /key already assigned/i.test(message)) continue;
        throw error;
      }
      return claims.map((claim, i) => toWallet(claim.id, claim.address, specs[i]!.chain, claim.key_method ?? specs[i]!.keyMethod));
    }
  }


  /**
   * Claims a pregenerated wallet, trying every gateway rather than only the
   * first that answers.
   *
   * gatewayGet fails over on transport errors alone, which is right for a
   * read that every gateway answers identically. A pool claim is not one of
   * those: each gateway serves from its own watchlist, those watchlists drift
   * apart in practice, and a gateway with nothing left replies 200 with an
   * error body - so the usual failover never triggers and the claim fails
   * with wallets sitting on the gateway next door. Seen locally with gate1 on
   * zero while gates 2, 3 and 4 each held four.
   *
   * "No wallet here" is a node-local answer rather than a network-wide truth,
   * which is what makes trying the next one correct instead of merely
   * hopeful - unlike a ledger rejection, where every node agrees and moving
   * on would just be asking a second time for the same no.
   */
  private async claimFromAnyGateway(
    chain: VarnirChainInput,
    poolSymbol: string,
    keyMethod: KeyMethod,
  ): Promise<PregenClaim & {id: string; address: string}> {
    // ?identity= lets the gateway refuse an account already past its wallet cap (walletCapOverage).
    const suffix = `/pregen-pool/claim/${encodeURIComponent(chain)}/${encodeURIComponent(
      poolSymbol,
    )}/${encodeURIComponent(keyMethod)}?identity=${encodeURIComponent(this.identity)}`;

    let lastError: string | null = null;
    for (const gateway of this.config.gateways) {
      let claim: PregenClaim;
      try {
        // Never shared: a claim takes a wallet out of the pool, so two claims must be two requests.
        claim = await gatewayGet<PregenClaim>([gateway], suffix, {share: false});
      } catch (error) {
        lastError = error instanceof Error ? error.message : String(error);
        continue;
      }
      // A plan refusal is the account's, not this gateway's: every gateway would say the same.
      const planRefusal = parsePlanLimit(claim);
      if (planRefusal) throw new VarnirError('PLAN_LIMIT', planRefusal.error, {planLimit: planRefusal});
      if (claim.error) {
        lastError = claim.error;
        continue;
      }
      if (claim.id && claim.address) return claim as PregenClaim & {id: string; address: string};
      lastError = `${gateway} returned no wallet for ${chain}.`;
    }
    throw new Error(
      `No ${chain} wallet could be claimed from any of the ${this.config.gateways.length} gateways. ` +
        `Last answer: ${lastError ?? 'none'}`,
    );
  }

  /**
   * This identity's L2 balances, read straight off its own ledger stream -
   * the running totals Varnir.Deposit maintains as deposits are credited,
   * already summed across however many wallets fed them.
   *
   * L2, not L1: this is the ledger's own book-keeping, not a live RPC call
   * against a specific wallet's on-chain balance. An L1 transfer the ledger
   * never saw is not reflected here.
   */
  async getBalances(): Promise<VarnirBalance[]> {
    const stream = (await this.getIdentityStream()) as StreamDoc;
    // One registry read for the whole set, and a failure to read it must not
    // fail the balances themselves - raw amounts are still exact and correct
    // without it; only the scale and ticker go unknown.
    const registry = await this.listTokens().catch(() => [] as VarnirToken[]);
    // Advisory reserved map: what THIS identity has committed to its own open
    // resting orders, per partition. Best-effort - a failed book fetch must not
    // fail the balances (raw is still exact), so reserved falls back to unknown.
    // An approved order's give is already out of the balance (in its hold),
    // so it is not reserved a second time.
    let reservedMap: Map<string, bigint> | null;
    try {
      reservedMap = await this.reservedByPartition(heldOrderHashes(stream));
    } catch (error) {
      reservedMap = null;
      this.warnAdvisoryReserved('getBalances', error);
    }
    const heldMap = heldByPartition(stream);
    // Every partition with a balance, plus any that is only held.
    const partitions: Record<string, Record<string, {balance?: string}>> = {};
    for (const [ledgerCode, tokens] of Object.entries(stream.layer2 ?? {})) {
      partitions[ledgerCode] = {...tokens};
    }
    for (const key of heldMap.keys()) {
      const sep = key.indexOf(':');
      const ledgerCode = key.slice(0, sep);
      const token = key.slice(sep + 1);
      partitions[ledgerCode] ??= {};
      partitions[ledgerCode]![token] ??= {balance: '0'};
    }
    const balances: VarnirBalance[] = [];
    for (const [ledgerCode, tokens] of Object.entries(partitions)) {
      const chain = chainFromLedgerCode(ledgerCode);
      for (const [token, data] of Object.entries(tokens)) {
        const raw = data.balance ?? '0';
        const held = (heldMap.get(partitionKey(ledgerCode, token)) ?? BigInt(0)).toString();
        const reservedRaw = reservedMap?.get(partitionKey(ledgerCode, token)) ?? BigInt(0);
        const rawBig = safeBigInt(raw);
        const availableBig = rawBig !== null && rawBig > reservedRaw ? rawBig - reservedRaw : BigInt(0);
        const reserved = (rawBig === null ? BigInt(0) : reservedRaw).toString();
        const available = rawBig === null ? raw : availableBig.toString();
        const reservedKnown = reservedMap !== null && rawBig !== null;
        if (token === NATIVE_TOKEN_KEY) {
          const info = chain ? chainConfig(chain) : null;
          balances.push({
            chain,
            token: null,
            symbol: info?.nativeSymbol ?? ledgerCode,
            raw,
            amount: info ? fromRawAmount(raw, info.nativeDecimals) : null,
            decimals: info?.nativeDecimals ?? null,
            reserved,
            available,
            reservedKnown,
            held,
          });
          continue;
        }
        // The registry is the only correct source for a token's scale. Before
        // this, decimals came from a symbol table - so an address-keyed
        // balance matched nothing, and every token balance came back with the
        // 40-character address as its `symbol` and a null `amount`.
        const meta = registry.find(
          (entry) =>
            entry.network.toLowerCase() === ledgerCode.toLowerCase() &&
            normaliseTokenAddress(entry.address) === normaliseTokenAddress(token),
        );
        const legacy = meta ? undefined : LEGACY_SYMBOL_DECIMALS[token.toUpperCase()];
        const decimals = meta?.decimals ?? legacy?.decimals ?? null;
        balances.push({
          chain,
          token,
          symbol: meta?.symbol ?? legacy?.symbol ?? token,
          raw,
          amount: decimals === null ? null : fromRawAmount(raw, decimals),
          decimals,
          reserved,
          available,
          reservedKnown,
          held,
        });
      }
    }
    return balances;
  }

  /**
   * Sums THIS identity's OWN open resting orders' `give` amounts, per asset
   * partition (ledger network code + L2 token key), as exact BigInt. This is
   * the `reserved` half of the advisory reserved/available guard (see
   * `getBalances` and `assertWithinAvailable`).
   *
   * Fund safety is enforced by Varnir.Swap regardless (it re-checks balance at
   * fill); this only stops a caller stranding its own resting orders. Reads the
   * public order book via `getOrderBook`, so it can throw (gateway down) - every
   * caller here treats that as best-effort.
   *
   * `held` names this identity's APPROVED orders (its `orderHold` keys):
   * their give already left the balance at approval, so counting them here
   * as well would subtract the same funds twice.
   */
  private async reservedByPartition(held: Set<string> = new Set()): Promise<Map<string, bigint>> {
    const book = await this.getOrderBook();
    const map = new Map<string, bigint>();
    for (const entry of book) {
      const order = entry.order;
      if (!order || order.maker !== this.identity) continue;
      if (entry.orderHash && held.has(entry.orderHash)) continue;
      const give = order.give;
      if (!give) continue;
      const amount = safeBigInt(give.amount);
      if (amount === null) continue; // a malformed row is not evidence of a reservation
      const key = partitionKey(give.network, give.token);
      map.set(key, (map.get(key) ?? BigInt(0)) + amount);
    }
    return map;
  }

  /**
   * ADVISORY, BEST-EFFORT phantom-order guard for a debit of `amountRaw` (raw
   * smallest units) from `network`/`tokenKey`. Throws `VarnirError`
   * `INSUFFICIENT_BALANCE` only when it can POSITIVELY prove the debit would
   * strand one of THIS identity's own open resting orders - i.e. the amount
   * exceeds `available` (= total balance - reserved).
   *
   * Fund safety is guaranteed by the contract regardless (it re-checks balance
   * at fill and rejects), so this is deliberately conservative: any failure
   * reading the open orders leaves the operation to PROCEED (surfaced via
   * `console.warn`), never hard-blocking a send when the gateway is flaky -
   * unless `strictReservedGuard` was set, in which case a fetch failure throws.
   *
   * It also only reads the identity's total balance (an extra gateway read)
   * when there actually IS something reserved on this partition - so a caller
   * with no open orders on the asset behaves exactly as before this guard.
   */
  private async assertWithinAvailable(
    network: string,
    tokenKey: string,
    amountRaw: string,
    action: string,
  ): Promise<void> {
    let reserved: bigint;
    try {
      reserved = (await this.reservedByPartition()).get(partitionKey(network, tokenKey)) ?? BigInt(0);
    } catch (error) {
      if (this.strictReservedGuard) {
        throw new VarnirError(
          'NODE_UNREACHABLE',
          `${action}: could not read open orders to check available balance, and strictReservedGuard is set. ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
      this.warnAdvisoryReserved(action, error);
      return;
    }
    if (reserved <= BigInt(0)) return; // nothing committed - nothing to strand

    // There IS a reservation; now the total is needed to compute available.
    // The same read names the approved orders, whose give is already out of
    // the balance (in a hold) and so reserves nothing more.
    let total: bigint;
    try {
      const stream = (await this.getIdentityStream()) as StreamDoc;
      total = safeBigInt(stream.layer2?.[network]?.[tokenKey]?.balance ?? '0') ?? BigInt(0);
      const held = heldOrderHashes(stream);
      if (held.size > 0) {
        reserved = (await this.reservedByPartition(held)).get(partitionKey(network, tokenKey)) ?? BigInt(0);
        if (reserved <= BigInt(0)) return;
      }
    } catch (error) {
      this.warnAdvisoryReserved(action, error);
      return; // can't compute available -> advisory guard steps aside
    }
    const available = total > reserved ? total - reserved : BigInt(0);
    if (safeBigInt(amountRaw) !== null && (safeBigInt(amountRaw) as bigint) > available) {
      throw new VarnirError(
        'INSUFFICIENT_BALANCE',
        `${action}: amount ${amountRaw} exceeds the available balance of ${available.toString()} on ${network}/${tokenKey}. ` +
          `Your total is ${total.toString()}, but ${reserved.toString()} is committed to your own open resting orders, ` +
          `which would be left unfillable. Cancel an order or reduce the amount. ` +
          `(Advisory: the Varnir.Swap contract still guarantees fund safety regardless.)`,
      );
    }
  }

  /** Surfaces a best-effort reserved/available fetch failure without failing the operation. */
  private warnAdvisoryReserved(action: string, error: unknown): void {
    // eslint-disable-next-line no-console
    console.warn(
      `[varnir] ${action}: could not read open orders for the advisory reserved/available guard; ` +
        `proceeding without it (fund safety is enforced by the contract). ${
          error instanceof Error ? error.message : String(error)
        }`,
    );
  }

  /**
   * Sends `options.amount` to `options.to`, choosing where it settles per
   * `options.settlement` (default `'auto'`):
   *
   *  - `to` is a Varnir identity (`isIdentityId`): always settles on the
   *    ledger via `transferOnLedger` - no lookup needed, no L1 gas.
   *  - `to` is an L1 address: `'auto'`/`'ledger'` look it up with
   *    `GET /wallets/by-address/<ledgerCode>/<to>` first. If it names a
   *    Varnir wallet with a live owner, the transfer settles on the ledger
   *    the same way, carrying `wallet`/`toAddress` so the contract can
   *    confirm the wallet's owner still matches before crediting it. If the
   *    lookup finds nothing (404), the wallet has no owner (an unassigned
   *    pool wallet), or `settlement: 'l1'` was passed (skipping the lookup
   *    entirely), it falls back to `sendOnL1` - the pre-existing L1
   *    withdrawal path this method used to be. A lookup failure that is NOT
   *    a 404 (an outage, a timeout) also falls back under `'auto'`, since a
   *    lookup being unavailable should never block a payment - but is
   *    rethrown under `'ledger'`, which never silently downgrades to L1.
   *  - The wallet's owner having been recovered to a successor identity
   *    (Varnir.Recovery) refuses the ledger credit outright. `'auto'` falls
   *    back to L1 for this case too - the deposit lands there and is later
   *    swept to the new identity - while `'ledger'` rethrows.
   *  - `settlement: 'ledger'` with no ledger route available throws
   *    `VarnirError('VALIDATION', ...)` and sends nothing.
   *
   * Retrying after an unknown outcome: the repeat-payment guard fingerprints
   * `to` as the credited identity on the ledger route but as the L1 address
   * on the L1 route, and `'auto'` re-runs the lookup on every call - so a
   * retry must pin the SAME explicit `settlement` (`'ledger'` or `'l1'`) as
   * the original attempt, or a route flip between attempts gives the guard
   * nothing to match and the payment can go out twice. A `REPEAT_PAYMENT`'s
   * `priorUmid` may also be an identical payment from another key/device of
   * this identity in the window - verify it before assuming it was yours.
   *
   * Every result carries `settledOn` so a caller can tell which path was
   * actually taken. See `sendOnL1`'s own doc comment for everything about
   * the L1 path itself (presign, native vs token, the co-sign/treasury
   * proposal case) - none of that changed, it just moved there.
   */
  async send(options: SendOptions): Promise<VarnirTransfer> {
    // Checked before anything - including the address lookup - goes out.
    validatePayoutSpeed(options.speed);
    if (options.maxWithdrawalTenantFee !== undefined && (typeof options.maxWithdrawalTenantFee !== 'string' || !/^[0-9]{1,40}$/.test(options.maxWithdrawalTenantFee))) {
      throw new VarnirError('VALIDATION', "maxWithdrawalTenantFee must be a whole-number string in the asset's smallest unit");
    }
    const chain = sendChain(options);
    const settlement = options.settlement ?? 'auto';
    // The destination must be a well-formed address for THIS network before the
    // by-address lookup, the ledger or a signature sees it (core-contract 5.2).
    // An identity id is a ledger target, not an L1 address, unless the caller
    // pinned 'l1'.
    if (settlement === 'l1' || !isIdentityId(options.to)) assertValidL1Address(chain, options.to);
    if (settlement === 'l1') return this.sendOnL1(options, chain);

    const ledgerCode = chainConfig(chain).ledgerCode;
    const common = {
      chain,
      amount: options.amount,
      token: options.token,
      expireAt: options.expireAt,
      ref: options.ref,
      repeat: options.repeat,
      ...(options.maxTenantFee !== undefined ? {maxTenantFee: options.maxTenantFee} : {}),
    };

    if (isIdentityId(options.to)) {
      const moved = await this.transferOnLedger({...common, to: options.to});
      return {...moved, ...(options.wallet ? {wallet: options.wallet} : {}), settledOn: 'ledger'};
    }

    let owner: string | null = null;
    let walletId: string | undefined;
    try {
      const found = await gatewayGet<{id: string; owner: string | null}>(
        this.config.gateways,
        `/wallets/by-address/${encodeURIComponent(ledgerCode)}/${encodeURIComponent(options.to)}`,
      );
      owner = found.owner;
      walletId = found.id;
    } catch (error) {
      // 404 = not a Varnir address. Any other failure: 'auto' must not block a
      // payment on a lookup outage, but 'ledger' must never fall back to L1.
      if (settlement === 'ledger' && !isNotFound(error)) throw error;
    }

    if (owner && walletId) {
      try {
        const moved = await this.transferOnLedger({...common, to: owner, wallet: walletId, toAddress: options.to});
        return {...moved, ...(options.wallet ? {wallet: options.wallet} : {}), settledOn: 'ledger'};
      } catch (error) {
        // The wallet's owner has been recovered to a new identity. On L1 the
        // deposit lands and is swept to the new identity, so 'auto' goes there.
        if (settlement === 'ledger' || !/Identity recovered/.test(String((error as Error)?.message ?? error))) {
          throw error;
        }
        return this.sendOnL1(options, chain);
      }
    }

    if (settlement === 'ledger') {
      throw new VarnirError(
        'VALIDATION',
        `${options.to} is not a Varnir identity or wallet on ${chain}, and settlement 'ledger' does not allow L1`,
      );
    }
    return this.sendOnL1(options, chain);
  }

  /**
   * Sends the chain's native currency (ETH on Sepolia, TRX on Tron Nile)
   * out of one of this identity's own wallets.
   *
   * This submits ONE transaction and returns its umid. It does NOT wait for
   * the money to move: what the ledger accepts is a *presign* request, and
   * the real L1 broadcast is finished asynchronously by the gateway's own
   * presign queue. Poll `getTransfer(umid)`, or `waitForTransfer(umid)`.
   *
   * Handles both native and token sends. Native skips fee calculation
   * entirely - the wallet pays its own L1 gas out of the native balance it
   * holds, so this needs a wallet that is already funded. A token send (see
   * `SendOptions.token`) goes down Varnir.CryptoTransfer's delegation/fee
   * branch instead, with the token's L1 contract and decimals resolved
   * against the on-ledger registry.
   *
   * A send that trips a governed key's `coSignOver` threshold is NOT thrown as
   * `POLICY_COSIGN_REQUIRED` (that code comes from Varnir.Swap, which has no
   * propose/confirm flow to hold a leg in) - here it SUCCEEDS and comes back
   * with `.proposal` set, having moved no money. Check that, not a caught
   * error, before telling anyone the money is on its way. See errors.ts.
   *
   * `$entry: 'sign'` is what the contract is written to be *asked* for;
   * its vote() rewrites it to 'presign' itself for every network in its own
   * forcedNetworks list, which is both of Varnir's. Letting the contract
   * choose the mechanism is what leaves room for the gasless path to be
   * picked up later without a client change.
   *
   * Called directly when `SendOptions.settlement` is `'l1'`, and as the
   * fallback from `send()`'s ledger-routing logic in every other case.
   */
  private async sendOnL1(options: SendOptions, chain: VarnirChainInput): Promise<VarnirTransfer> {
    return this.sendOnL1Once(options, chain, null);
  }

  /**
   * sendOnL1; `retryOf` is set on the one rebuild that names the shard after a remembered switch-off went stale: the
   * refusal that started it, thrown as is (no second send) when the fresh reads find no usable tenancy.
   *
   * A MEMBER of a tenancy (identityTenancy, the same rule transferOnLedger tags by) names its shard UNSIGNED in
   * `$o.tenant` with the fee bound `$i.owner.tenant = {version, [parentVersion,] [maxFee]}` (buildMemberWithdrawal; W2,
   * B6 of the tenancy-leave and tag-free-fees design): with tag-free fees on, the member pays
   * Varnir's price from its own credits and the tenancy's `withdrawal` fee goes to the shard; untagged, the ledger
   * refuses it ("name its shard"). With them off the ledger refuses the shard (a switch-off refusal) and the plain
   * withdrawal is sent once more, remembered for TAG_FREE_OFF_MEMORY_MS as for a transfer.
   */
  private async sendOnL1Once(options: SendOptions, chain: VarnirChainInput, retryOf: LedgerRejection | null): Promise<VarnirTransfer> {
    const {ledgerCode, nativeDecimals} = chainConfig(chain);

    // A token withdrawal names the token's L1 contract as its L2 partition key
    // (a ticker names a different contract on every chain), resolved against the
    // on-ledger registry for decimals - identical to transferOnLedger, so an
    // unknown token is refused rather than misscaled. Omitted = native.
    let tokenKey = NATIVE_TOKEN_KEY;
    let decimals = nativeDecimals;
    if (options.token) {
      const normalised = registryTokenKey(ledgerCode, options.token);
      const described = await this.getToken(ledgerCode, normalised);
      if (!described) {
        throw new VarnirError(
          'VALIDATION',
          `${options.token} is not in the token registry for ${chain}, so its decimals are unknown and an amount cannot be scaled safely. Use listTokens() to see what this network credits.`,
        );
      }
      tokenKey = normalised;
      decimals = described.decimals;
    }

    const expireAt = validateExpireAt(options.expireAt, 'send');
    const repeat = repeatFields(options, 'send');
    const amountRaw = toRawAmount(options.amount, decimals);
    // Bitcoin: the speed is signed into $i (btcPreSignHold sizes the hold and
    // minigate the fee rate by it); omitted, the contract's default applies.
    const bitcoin = tryNetworkFacts(chain)?.family === 'bitcoin';
    const btcSpeed = bitcoin ? validatePayoutSpeed(options.speed) : undefined;

    const plainTx = (): Record<string, any> => ({
        $contract: contractRef(this.config.contracts.cryptoTransfer),
        $namespace: this.config.namespace,
        $entry: 'sign',
        $i: {
          owner: {
            $stream: this.identity,
            network: ledgerCode,
            token: tokenKey,
            amount: amountRaw,
            to: options.to,
            ...repeat,
            ...(btcSpeed ? {speed: btcSpeed} : {}),
          },
        },
        // No $r.wallet: the client no longer CHOOSES which wallet signs. The
        // client's view of L1 balances is stale by construction (read over the
        // gateway some time before submitting), and a caller naming the wallet
        // is the same shape as one naming the network or token contract - both
        // of which have been exploitable. The gateway is the last hop before
        // signing, holds the freshest per-wallet L1 view, and now selects a
        // wallet that actually covers the send there (see minigate's
        // selectSigningWallet). The debit still lands on the owner's pooled L2
        // balance regardless of which wallet ends up signing.
        $r: {},
    });
    // A member names its shard (W2); everyone else sends the plain withdrawal.
    // The L1 path is the only reader of maxWithdrawalTenantFee (the ledger routes never see it).
    const own = await this.buildOwnWithdrawal(plainTx(), amountRaw, options.maxWithdrawalTenantFee ?? options.maxTenantFee);
    const member = own.built;
    if (retryOf && !member) throw retryOf;
    // Advisory phantom-order guard: don't let a withdrawal strand this
    // identity's own open resting orders. Best-effort - see assertWithinAvailable.
    // A member's withdrawal also debits the tenancy fee, in the same asset.
    await this.assertWithinAvailable(ledgerCode, tokenKey, member ? (BigInt(amountRaw) + BigInt(member.quote.fee)).toString() : amountRaw, 'send');
    const signed = (body: Record<string, any>) => {
      const tx = {$sigs: {} as Record<string, string>, $tx: body};
      // Time-bound and make the tx unique BEFORE signing - see stampExpiry.
      // A caller-supplied expireAt makes a retry reproduce the same umid (idempotency).
      stampExpiry(tx.$tx as {$expire?: number}, expireAt);
      tx.$sigs[this.identity] = signPayload(tx.$tx, this.requireLedgerKey('send'));
      return tx;
    };

    let response: LedgerResponse;
    let sentMember: MemberWithdrawal | null = member;
    try {
      // A member's withdrawal writes the tenancy's shard: it enters at the tenant family's node, as a tagged transfer does.
      response = member
        ? await sendToStreamNode(this.config.ledgerNodes, signed(member.tx), {tenantId: member.entryLabel})
        : await sendToAnyNode(this.config.ledgerNodes, signed(plainTx()));
    } catch (error) {
      // Plain only because a switch-off refusal was remembered, and refused "name its shard": the switch has since been
      // turned on. Forget it and build the withdrawal again, naming the shard (with fresh reads), once, in this same call.
      if (!member && own.remembered && error instanceof LedgerRejection && /belongs to a tenancy: name its shard/.test(error.message)) {
        this.tagFreeOff = null;
        if (retryOf || error.afterTransportFailure) throw error;
        return this.sendOnL1Once(options, chain, error);
      }
      // Refused only because tag-free fees are off (SWITCH_OFF_TAG_REFUSALS): the plain withdrawal, once, as before.
      // Never after a transport failure (the first may have committed). Refused again (the switch is on): the first
      // refusal is thrown.
      if (!member || !(error instanceof LedgerRejection) || error.afterTransportFailure || !isSwitchOffTagRefusal(error.message)) throw error;
      try {
        response = await sendToAnyNode(this.config.ledgerNodes, signed(plainTx()));
      } catch (second) {
        throw second instanceof LedgerRejection && /belongs to a tenancy: name its shard/.test(second.message) ? error : second;
      }
      sentMember = null;
      this.tagFreeOff = {until: Date.now() + TAG_FREE_OFF_MEMORY_MS, tm: own.tmKey};
    }
    if (!response.$umid) {
      throw new Error('The ledger accepted the transfer but returned no transaction id to track it by.');
    }

    const transfer: Omit<VarnirTransfer, 'settledOn'> = {
      umid: response.$umid,
      // The wallet the caller referenced - see VarnirTransfer.wallet's doc
      // comment for why the ACTUAL signer may differ and isn't known here.
      ...(options.wallet ? {wallet: options.wallet} : {}),
      ...(sentMember ? {tenant: {shardId: sentMember.shardId, quote: sentMember.quote}} : {}),
    };

    // A treasury-gated send succeeds without sending: the contract returns
    // before it ever reaches commitPreSign, having written the request to a
    // new stream instead. From out here the two outcomes are indistinguishable
    // - same shape of success, same umid - so the only way to tell is to look
    // at what was created.
    const {proposal, hold} = await this.inspectCreated(response, 'l1');
    if (proposal) {
      // Held for co-sign: nothing went out, so there is no payout to speed up
      // and nothing is recorded. The proposal does not carry the speed either.
      transfer.proposal = proposal;
      return {...transfer, settledOn: 'l1'};
    }

    const result: VarnirTransfer = {
      ...transfer,
      settledOn: 'l1',
      speed: options.speed ?? (bitcoin ? BITCOIN_DEFAULT_PAYOUT_SPEED : DEFAULT_PAYOUT_SPEED),
    };
    // Held for 24 hours (first payment to this address). The debit happened
    // and the presign exists, so the speed is still recorded below - it
    // applies once the hold is released (design Section 6).
    if (hold) {
      result.hold = hold;
      this.rememberHold(result.umid, hold);
    }
    // Only an EXPLICIT choice is recorded. An omitted speed is the default and
    // sends no extra request, so existing callers' traffic is unchanged.
    if (options.speed !== undefined) {
      result.speedRecorded = await this.recordWithdrawalSpeed(result.umid, options.speed);
    }
    return result;
  }

  /**
   * sendOnL1's member-paid withdrawal (W2) for the tenancy this identity's own membership record names, or `built` null
   * to send the plain withdrawal: not a member the ledger counts (readOwnTenancy), a remembered switch-off refusal for
   * the same record (`remembered`; the capped form names no id either, so the memory applies with a cap too), or a
   * tenancy whose config the builder cannot use (the ledger decides). The caller's own cap (`maxFee`, below the quote or
   * malformed) is refused, nothing signed.
   */
  private async buildOwnWithdrawal(tx: Record<string, any>, amountRaw: string, maxFee: string | undefined): Promise<{built: MemberWithdrawal | null; tmKey: string; remembered: boolean}> {
    const t = await this.readOwnTenancy(true, 'withdrawal');
    const none = {built: null, tmKey: t.tmKey, remembered: t.remembered};
    if (!t.tenantId) return none;
    try {
      const built = buildMemberWithdrawal({
        tx,
        from: this.identity,
        amount: amountRaw,
        tenantId: t.tenantId,
        master: t.master,
        ...(typeof t.master.parentId === 'string' ? {parent: t.parent} : {}),
        senderState: t.own,
        ...(maxFee !== undefined ? {maxFee} : {}),
      });
      return {built, tmKey: t.tmKey, remembered: false};
    } catch (e) {
      if (e instanceof VarnirError && !/^(amount must|maxTenantFee must|This identity's tenancy now charges)/.test(e.message)) return none;
      throw e;
    }
  }

  /**
   * How long `recordWithdrawalSpeed` waits before its one retry after a 503.
   * Static and mutable only so tests (and the request-vector generator) can
   * shorten it; not part of the public API.
   */
  private static withdrawalSpeedRetryDelayMs = 2_000;

  /**
   * Records the payout speed chosen for an L1 withdrawal that went out, with
   * Varnir's API: `POST /api/withdrawals/speed`, body exactly
   * `JSON.stringify({umid, speed})` (that string is what is signed), route tag
   * `"POST /api/withdrawals/speed"`. Mirrors the web wallet's
   * `postWithdrawalSpeed` (the scanner's send-speed.ts).
   *
   * BEST-EFFORT, AND NEVER THROWS. It runs after the ledger accepted the
   * withdrawal, so the money has already moved; failing `send()` here would
   * invite the caller to send again. Resolves true on any 2xx (the API keeps
   * the first choice for a umid and answers 200 to a repeat too), false on
   * anything else:
   *  - 503: the API could not read the identity yet (a gateway blip, or an
   *    identity that is not on the ledger at all) - retried ONCE after
   *    `withdrawalSpeedRetryDelayMs`.
   *  - a network error or timeout: retried once the same way.
   *  - 429 (rate limited), 401, 400, anything else: given up at once.
   *
   * WHICH KEY SIGNS. The route is `requireIdentityOwner`: it derives the
   * identity from the signing public key (`computeIdentity`) and accepts only
   * the identity's OWN onboarding key. So this signs with the ledger key that
   * just signed the withdrawal (`privateKeyHex`), never with `signingKeyForApi`
   * - an attached `apiKey` is a separate off-ledger authority that hashes to
   * no identity, and the route would refuse it. A client whose `privateKeyHex`
   * is a secondary ledger authority rather than the onboarding key cannot
   * satisfy the route either; the request is still attempted (the route, not
   * this client, is the authority on who may record) and reports false.
   */
  private async recordWithdrawalSpeed(umid: string, speed: PayoutSpeed): Promise<boolean> {
    const privateKeyHex = this.privateKeyHex;
    const publicKeyHex = this.publicKeyHex;
    // Unreachable after a send (which needs the ledger key), but never throw here.
    if (!privateKeyHex || !publicKeyHex) return false;

    const bodyText = JSON.stringify({umid, speed});
    for (let attempt = 0; attempt < 2; attempt++) {
      if (attempt > 0) await delay(VarnirClient.withdrawalSpeedRetryDelayMs);
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), WITHDRAWAL_SPEED_TIMEOUT_MS);
      try {
        // Signed per attempt: the timestamp is part of the signed message and
        // the API refuses one more than 5 minutes off its clock.
        const response = await fetch(`${this.config.apiBaseUrl}/api/withdrawals/speed`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            ...buildApiKeyAuthHeaders(WITHDRAWAL_SPEED_ROUTE_TAG, bodyText, publicKeyHex, privateKeyHex),
          },
          body: bodyText,
          signal: controller.signal,
        });
        if (response.ok) return true;
        if (response.status !== 503) return false;
      } catch {
        // Network error or timeout: fall through to the one retry.
      } finally {
        clearTimeout(timer);
      }
    }
    return false;
  }

  /**
   * Moves a pooled L2 balance to ANOTHER IDENTITY on this ledger. No L1
   * transaction, no gas, and no bridge.
   *
   * This is the piece that makes an exchange possible without anyone holding the funds.
   * Both sides of a trade are balances on the same ledger, so a swap is two
   * of these - each party moves what they hold to the other. Nothing is
   * staked, nothing is pooled, and no third party ever holds both sides.
   * Because the assets never leave L2, the two legs can be on DIFFERENT
   * chains: Tron USDT one way and Sepolia ETH the other is the same
   * operation twice, not a bridge.
   *
   * `to` is an IDENTITY, not an L1 address - that is the whole difference
   * from `send()`, which withdraws to a chain. Sending to an L1 address here
   * would be rejected by the contract, which requires the recipient to be a
   * stream it can credit.
   *
   * FEES. A chargeable token (USDT today) carries the L2 transfer fee on top
   * of the amount, so the sender needs amount + fee. The chain's native asset
   * moves free. `getBalances()` is the honest check before calling this.
   *
   * Like `send()`, a transfer that trips a governed key's `coSignOver`
   * threshold is NOT thrown as `POLICY_COSIGN_REQUIRED` - it SUCCEEDS and
   * comes back with `.proposal` set, having moved no money. Check that, not
   * a caught error, before telling anyone the money has moved. See
   * `send()`'s own doc comment and errors.ts.
   */
  async transferOnLedger(
    options: LedgerTransferOptions,
  ): Promise<{umid: string; proposal?: TransferProposal; hold?: TransferHold; tenant?: {shardId: string; quote: MembershipTransfer['quote']}}> {
    return this.transferOnLedgerOnce(options, null);
  }

  /**
   * transferOnLedger; `retryOf` is set on the one tagged rebuild after a remembered switch-off went stale: the refusal
   * that started it, thrown as is (no second send) when the fresh reads find no usable tenancy.
   */
  private async transferOnLedgerOnce(
    options: LedgerTransferOptions,
    retryOf: LedgerRejection | null,
  ): Promise<{umid: string; proposal?: TransferProposal; hold?: TransferHold; tenant?: {shardId: string; quote: MembershipTransfer['quote']}}> {
    const {ledgerCode, nativeDecimals} = chainConfig(options.chain);

    // The token key is the L2 PARTITION KEY, so it has to be the normalised
    // contract address rather than a ticker - "USDT" names a different
    // contract on every chain, and a symbol here would debit a partition that
    // does not exist.
    let tokenKey = NATIVE_TOKEN_KEY;
    let decimals = nativeDecimals;
    if (options.token) {
      const normalised = registryTokenKey(ledgerCode, options.token);
      const described = await this.getToken(ledgerCode, normalised);
      if (!described) {
        throw new VarnirError(
          'VALIDATION',
          `${options.token} is not in the token registry for ${options.chain}, so its decimals are unknown and an amount cannot be scaled safely. Use listTokens() to see what this network credits.`,
        );
      }
      tokenKey = normalised;
      decimals = described.decimals;
    }

    const expireAt = validateExpireAt(options.expireAt, 'transferOnLedger');
    const repeat = repeatFields(options, 'transferOnLedger');
    const amountRaw = toRawAmount(options.amount, decimals);
    // A tenant-tagged transfer (membership signing) is built by tenant-tag.ts, the gateway's shape exactly: for the
    // tenancy the caller named, or else for the one this identity's own membership record names (identityTenancy).
    const own = options.tenant ? null : await this.buildOwnTenancyTagged(options, ledgerCode, tokenKey, amountRaw, expireAt, repeat);
    const tagged = options.tenant ? await this.buildTenantTagged(options, ledgerCode, tokenKey, amountRaw, expireAt, repeat) : own!.tagged;
    if (retryOf && !tagged) throw retryOf;
    // A tag this SDK added on its own carries the caller's cap as `maxFee` (optional, highly recommended; below the
    // quote refused here), or, with no cap, no bound at all: the tag-free form, which the ledger refuses a fee above 3% of the amount of the
    // amount (feeBoundShape). A tenancy the caller named keeps the gateway's shape, with the cap if one was given.
    if (tagged) {
      if (!options.tenant) tagged.tx = feeBoundShape(tagged.tx, tagged.quote.fee, options.maxTenantFee);
      else if (options.maxTenantFee !== undefined) tagged.tx = feeBoundShape(tagged.tx, tagged.quote.fee, options.maxTenantFee);
    }
    // Advisory phantom-order guard (best-effort) - see assertWithinAvailable. A tagged transfer also debits the
    // tenant fee, in the same asset, so it is checked against amount + fee.
    await this.assertWithinAvailable(ledgerCode, tokenKey, tagged ? (BigInt(amountRaw) + BigInt(tagged.quote.fee)).toString() : amountRaw, 'transferOnLedger');
    // The untagged transfer: the hub, or the retry below.
    const plain = () => ({
      $sigs: {} as Record<string, string>,
      $tx: {
        $contract: contractRef(this.config.contracts.cryptoTransfer),
        $namespace: this.config.namespace,
        $entry: 'transfer',
        $i: {
          owner: {
            $stream: this.identity,
            network: ledgerCode,
            token: tokenKey,
            amount: amountRaw,
            // Set only when this transfer stands in for an address-routed
            // send (see VarnirClient.send): the L1 address the caller
            // actually asked to pay. Audit/display only - the contract
            // credits `to`/`$o.to.wallet` below, never this string.
            ...(options.toAddress !== undefined ? {toAddress: options.toAddress} : {}),
            // Deliberately NO `to` here. The contract rejects the transaction
            // outright if this carries one ("to should now be defined as $o"),
            // because the recipient is a stream it must be able to credit
            // rather than a string it would have to trust.
            ...repeat,
          },
        },
        // `wallet`, when set, is the recipient's WALLET stream id - the
        // contract checks it against that wallet's own on-ledger owner and
        // refuses the credit if they no longer match (see
        // LedgerTransferOptions.wallet's doc comment).
        $o: {to: {$stream: options.to, ...(options.wallet ? {wallet: options.wallet} : {})}},
      },
    });
    const tx = tagged ? {$sigs: {} as Record<string, string>, $tx: tagged.tx} : plain();
    // Time-bound and make the tx unique BEFORE signing - see stampExpiry.
    // A caller-supplied expireAt makes a retry reproduce the same umid (idempotency).
    // A tagged body already carries its $expire (the membership lease was checked against it).
    if (!tagged) stampExpiry(tx.$tx as {$expire?: number}, expireAt);
    tx.$sigs[this.identity] = signPayload(tx.$tx, this.requireLedgerKey('transferOnLedger'));

    // A tagged transfer writes the tenant's shard: it enters at the tenant family's node, as the tenant gateway and
    // the minigates send every tenant write (entry-node.ts), so it does not race their writes to the same shard.
    let response: LedgerResponse;
    let sentTagged = tagged;
    try {
      response = tagged
        ? await sendToStreamNode(this.config.ledgerNodes, tx, {tenantId: tagged.entryLabel})
        : await sendToAnyNode(this.config.ledgerNodes, tx);
    } catch (error) {
      // Untagged only because a switch-off refusal was remembered, and refused "name its shard": the switch has since
      // been turned on. Forget it and build the transfer again, tagged (with fresh reads), once, in this same call.
      if (!tagged && own?.remembered && error instanceof LedgerRejection && /belongs to a tenancy: name its shard/.test(error.message)) {
        this.tagFreeOff = null;
        if (retryOf || error.afterTransportFailure) throw error;
        return this.transferOnLedgerOnce(options, error);
      }
      // A tag this SDK added on its own, refused only because tag-free fees are off (SWITCH_OFF_TAG_REFUSALS): the
      // same transfer untagged, once, as before. Never after a transport failure (the first may have committed),
      // and never for a tenancy the caller named. Refused again (the switch is on): the first refusal is thrown.
      if (!tagged || options.tenant || !(error instanceof LedgerRejection) || error.afterTransportFailure || !isSwitchOffTagRefusal(error.message)) throw error;
      const retry = plain();
      stampExpiry(retry.$tx as {$expire?: number}, expireAt);
      retry.$sigs[this.identity] = signPayload(retry.$tx, this.requireLedgerKey('transferOnLedger'));
      try {
        response = await sendToAnyNode(this.config.ledgerNodes, retry);
      } catch (second) {
        throw second instanceof LedgerRejection && /belongs to a tenancy: name its shard/.test(second.message) ? error : second;
      }
      sentTagged = null;
      // The switch is off: skip self-tagging for a while (no tenancy read, no doomed tagged send), in memory only.
      this.tagFreeOff = {until: Date.now() + TAG_FREE_OFF_MEMORY_MS, tm: own!.tmKey};
    }
    if (!response.$umid) {
      throw new Error('The ledger accepted the transfer but returned no transaction id to track it by.');
    }

    const result: {umid: string; proposal?: TransferProposal; hold?: TransferHold; tenant?: {shardId: string; quote: MembershipTransfer['quote']}} = {umid: response.$umid};
    if (sentTagged) result.tenant = {shardId: sentTagged.shardId, quote: sentTagged.quote};
    // A treasury-gated transfer succeeds without moving anything - see
    // send()'s own comment above for why the two outcomes are otherwise
    // indistinguishable from out here. A first payment to a new recipient is
    // escrowed in an `l2.hold` instead of credited (design Section 2b).
    const {proposal, hold} = await this.inspectCreated(response, 'l2');
    if (proposal) result.proposal = proposal;
    else if (hold) {
      result.hold = hold;
      this.rememberHold(result.umid, hold);
    }
    return result;
  }

  /**
   * The tenant-tagged body for transferOnLedger's `tenant` option: reads the tenant master, a sub-tenant's parent and
   * this identity's own stream (for its `tm` record) straight from the ledger nodes (`POST /a/stream`: one node by
   * default, or `nodeReadQuorum` >= 2 agreeing; node-read.ts), then builds it with buildMembershipTransfer, which refuses early
   * with a TENANT_* code. No gateway is asked unless `nodeReadGatewayFallback` is set.
   */
  private async buildTenantTagged(
    options: LedgerTransferOptions,
    ledgerCode: string,
    tokenKey: string,
    amountRaw: string,
    expireAt: number | undefined,
    repeat: Record<string, unknown>,
  ): Promise<MembershipTransfer> {
    const tenantId = options.tenant?.id;
    if (typeof tenantId !== 'string' || !/^[0-9a-f]{64}$/.test(tenantId)) {
      throw new VarnirError('VALIDATION', 'tenant.id must be the 64-character hex id of the tenant master this identity joined.');
    }
    const first = await this.readAgreedStreams([tenantId, this.identity]);
    const master = first.get(tenantId)!;
    const senderState = first.get(this.identity)!;
    // An empty read is not found OR nodes that did not agree: neither proves "not a member".
    if (!master.doc) {
      throw new VarnirError('TENANT_READ_FAILED', `Could not read the tenant master ${tenantId} from the ledger nodes (${master.why}). Check the id, or retry.`);
    }
    if (!senderState.doc) {
      throw new VarnirError('TENANT_READ_FAILED', `Could not read this identity's own stream (${this.identity}) from the ledger nodes (${senderState.why}), so its membership is unknown. Retry shortly.`);
    }
    const parentId = typeof master.doc.parentId === 'string' ? master.doc.parentId : undefined;
    const parentRead = parentId ? (await this.readAgreedStreams([parentId])).get(parentId)! : undefined;
    if (parentId && !parentRead?.doc) {
      throw new VarnirError('TENANT_READ_FAILED', `Could not read the sub-tenant's parent master ${parentId} from the ledger nodes (${parentRead?.why}). Retry shortly.`);
    }
    const parent = parentRead?.doc ?? undefined;
    return buildMembershipTransfer({
      cryptoTransferId: this.config.contracts.cryptoTransfer,
      namespace: this.config.namespace,
      from: this.identity,
      to: options.to,
      network: ledgerCode,
      token: tokenKey,
      amount: amountRaw,
      tenantId,
      master: master.doc,
      ...(parentId ? {parent} : {}),
      senderState: senderState.doc,
      expire: expireAt ?? Date.now() + LEDGER_TX_TTL_MS,
      ownerExtra: {...(options.toAddress !== undefined ? {toAddress: options.toAddress} : {}), ...repeat},
      ...(options.wallet ? {toExtra: {wallet: options.wallet}} : {}),
    });
  }

  /**
   * A switch-off refusal of a self-added tag (tag-free fees off on the ledger), remembered for TAG_FREE_OFF_MEMORY_MS
   * for the membership record it was seen with: until then a transfer goes untagged without reading the tenancy.
   * In memory only, per client; never persisted; any change in the record (`tm`) ends it.
   */
  private tagFreeOff: {until: number; tm: string} | null = null;

  /**
   * transferOnLedger with no `tenant` option (M4 of the tag-free fee review, the backlog): the tagged body for the
   * tenancy this identity's own membership record names, or null to send untagged as before. Reads this identity's
   * stream; with a `tm.m` it reads that master (and a sub-tenancy's parent) and tags only when identityTenancy says
   * the ledger counts this identity a member of a live tenancy in `membership` signing. The tag is the gateway's shape
   * (buildMembershipTransfer): `id` (contracts accept it until B9), `version`, `maxFee`, the shard as `$o.tenant`, and
   * `$r.tenant` while the master does not record every shard's copy as current (a lapsed copy, M3).
   * Own stream unreadable or absent: null (untagged; the ledger decides). Tenancy unreadable: TENANT_READ_FAILED.
   * Also returns, for this call, the canonical `tm` the decision was made with (`tmKey`) and whether a remembered
   * switch-off refusal is why it is untagged (`remembered`).
   */
  private async buildOwnTenancyTagged(
    options: LedgerTransferOptions,
    ledgerCode: string,
    tokenKey: string,
    amountRaw: string,
    expireAt: number | undefined,
    repeat: Record<string, unknown>,
  ): Promise<{tagged: MembershipTransfer | null; tmKey: string; remembered: boolean}> {
    // A switch-off refusal remembered for this same membership record: send untagged without reading the tenancy.
    // Not with a cap: the capped form names the tenancy id, which the ledger accepts with the switch off too.
    const t = await this.readOwnTenancy(options.maxTenantFee === undefined, 'transfer');
    const untagged = {tagged: null, tmKey: t.tmKey, remembered: t.remembered};
    if (!t.tenantId) return untagged;
    const tenantId = t.tenantId;
    const master = t.master;
    const parentId = typeof master.parentId === 'string' ? master.parentId : undefined;
    const parent = t.parent;
    // A tenancy the ledger counts this identity a member of but whose config the builder cannot use (a malformed fee
    // config or priority map) is sent untagged: the ledger decides, as it did before clients tagged on their own.
    // identityTenancy has already ruled out a non-member, a revoked or stopped tenancy and `live` signing, so what the
    // builder can still refuse is that config, or this call's own input (`to`, `amount`), which is the caller's to see.
    try {
      const tagged = buildMembershipTransfer({
        cryptoTransferId: this.config.contracts.cryptoTransfer,
        namespace: this.config.namespace,
        from: this.identity,
        to: options.to,
        network: ledgerCode,
        token: tokenKey,
        amount: amountRaw,
        tenantId,
        master,
        ...(parentId ? {parent} : {}),
        senderState: t.own,
        expire: expireAt ?? Date.now() + LEDGER_TX_TTL_MS,
        ownerExtra: {...(options.toAddress !== undefined ? {toAddress: options.toAddress} : {}), ...repeat},
        ...(options.wallet ? {toExtra: {wallet: options.wallet}} : {}),
      });
      return {tagged, tmKey: t.tmKey, remembered: false};
    } catch (e) {
      if (e instanceof VarnirError && !/^(from and to|amount must)/.test(e.message)) return untagged;
      throw e;
    }
  }

  /**
   * This identity's own tenancy, as the ledger counts it (identityTenancy): its own stream (`own`), and when its `tm.m`
   * names a live tenancy in `membership` signing that still counts it a member, that `tenantId`, its `master` and a
   * sub-tenancy's `parent`; otherwise `tenantId` null (send untagged; the ledger decides). `tmKey` is the canonical `tm`
   * the answer was made with. `useMemory`: a switch-off refusal remembered for this same record (tagFreeOff) answers
   * null without reading the tenancy, with `remembered` true. Own stream unreadable or absent: null. Tenancy
   * unreadable: TENANT_READ_FAILED (nothing signed).
   */
  private async readOwnTenancy(
    useMemory: boolean,
    kind: 'transfer' | 'withdrawal' | 'send',
  ): Promise<{own: Record<string, unknown> | null; tenantId: string | null; master: any; parent: any; tmKey: string; remembered: boolean}> {
    const own = (await this.readAgreedStreams([this.identity])).get(this.identity)!;
    const tenantId = membershipTenancyId(own.doc);
    const tmKey = nodeCanonicalJson(own.doc?.tm ?? null);
    const none = {own: own.doc, tenantId: null, master: null, parent: undefined, tmKey, remembered: false};
    if (!tenantId) return none;
    if (useMemory && this.tagFreeOff) {
      if (Date.now() < this.tagFreeOff.until && this.tagFreeOff.tm === tmKey) return {...none, remembered: true};
      this.tagFreeOff = null;
    }
    const readOrNull = async (id: string, what: string): Promise<Record<string, unknown> | null> => {
      const r = (await this.readAgreedStreams([id])).get(id)!;
      if (r.doc) return r.doc;
      if (/^not found/.test(r.why)) return null;
      throw new VarnirError('TENANT_READ_FAILED', `Could not read ${what} ${id} from the ledger nodes (${r.why}), so whether this ${kind} carries its tenancy fee is unknown. Nothing was signed. Retry shortly.`);
    };
    const master = await readOrNull(tenantId, "this identity's tenancy");
    const parentId = master && typeof master.parentId === 'string' ? master.parentId : undefined;
    const parent = parentId ? await readOrNull(parentId, "this identity's tenancy's parent") : undefined;
    if (identityTenancy(this.identity, own.doc, master, parent) === null) return none;
    return {own: own.doc, tenantId, master, parent, tmKey, remembered: false};
  }

  /**
   * The tenancy fee a send of `amountRaw` (smallest unit of the asset sent) from this identity would carry, for the
   * review a wallet shows before signing, or null when this identity sends as the hub (no membership record, a record
   * without `m`, revoked, a stopped or `live` tenancy: identityTenancy, the rule send() tags by). Priced with the same
   * functions the SDK builds the send with (quoteMemberFee: quoteFee, or quoteSplit for a sub-tenancy) from the master's
   * current fee config: `transfer` for a send that settles on the ledger, `withdrawal` for an L1 withdrawal (W2). Pass
   * the one shown to send() as `maxTenantFee`, so a fee that rose in between is refused before signing. Reads only
   * (this identity's stream, its tenancy and a sub-tenancy's parent, from the ledger nodes); signs nothing.
   * TENANT_READ_FAILED when the tenancy cannot be read; VALIDATION for an amount that is not a whole-number string or a
   * fee config the quote cannot use.
   */
  async quoteTenantFee(options: {amountRaw: string}): Promise<TenantFeeQuote | null> {
    const amount = options.amountRaw;
    if (typeof amount !== 'string' || !/^[0-9]{1,40}$/.test(amount)) throw new VarnirError('VALIDATION', 'amountRaw must be a whole-number string in the smallest unit of the asset sent.');
    const t = await this.readOwnTenancy(false, 'send');
    if (!t.tenantId) return null;
    try {
      return {
        tenantId: t.tenantId,
        shardId: tenantShardStreamIdOf(t.tenantId, tenantShardIndexOf(this.identity, t.master.feeConfig)),
        transfer: quoteMemberFee(t.master, t.parent, 'transfer', amount),
        withdrawal: quoteMemberFee(t.master, t.parent, 'withdrawal', amount),
      };
    } catch (e) {
      throw new VarnirError('VALIDATION', `This identity's tenancy fee cannot be quoted: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /**
   * Whether tag-free tenancy fees (`tenantFeeFromIdentity`) are on, as more than half of this network's ledger nodes
   * serve Varnir.CryptoTransfer's contract data (tag-free-switch.ts). The gate a wallet uses before it shows a
   * member's ledger-transfer fee and signs it as `maxTenantFee`: a capped transfer is the tagged form, which the ledger
   * charges even with the switch OFF, so the cap is signed only once the switch is on. Cached a few minutes; never
   * throws; anything it cannot read is false (OFF: sign no transfer cap, as before). Reads only; signs nothing.
   * `fresh: true` asks the nodes now instead of answering from the cache (for the last check just before signing); it
   * still fails closed and still refreshes the cache.
   */
  async readTagFreeFeesOn(options: {fresh?: boolean} = {}): Promise<boolean> {
    return readTagFreeFeesOnFromNodes(this.config.ledgerNodes, this.config.contracts.cryptoTransfer, {fresh: options.fresh === true});
  }

  /**
   * Build an UNSIGNED atomic swap transaction. The maker gives `maker`, the taker
   * gives `taker`; both parties are inputs, so BOTH must sign it (via `signSwap`)
   * before it can be submitted. One ledger transaction settles both legs or
   * neither — Varnir.Swap. Token decimals are resolved from the on-ledger
   * registry exactly as `transferOnLedger` does, so an unknown token is refused
   * rather than misscaled.
   *
   * Flow: `maker.buildSwap(...)` -> `maker.signSwap(tx)` -> `taker.signSwap(tx)`
   * -> `taker.submitSwap(tx)` (either party may build or submit).
   */
  async buildSwap(options: SwapOptions): Promise<SwapTx> {
    const swapContract = this.config.contracts.swap;
    if (!swapContract) {
      throw new Error(
        'This network has no Varnir.Swap contract configured (config.contracts.swap). Deploy it and set its id in networks.ts before swapping.',
      );
    }
    const maker = await this.resolveSwapLeg(options.maker, 'maker');
    const taker = await this.resolveSwapLeg(options.taker, 'taker');
    if (maker.$stream === taker.$stream) {
      throw new Error('A swap needs two different identities (maker and taker cannot be the same).');
    }
    // Advisory phantom-order guard on the maker leg, but only when the maker is
    // THIS identity (reserved is computed for this identity's own resting
    // orders) - if a taker builds the swap, the maker leg is not theirs to gate.
    // Best-effort - see assertWithinAvailable.
    if (maker.$stream === this.identity) {
      await this.assertWithinAvailable(maker.network, maker.token, maker.amount, 'buildSwap');
    }
    const tx: SwapTx = {
      $sigs: {},
      $tx: {
        $contract: contractRef(swapContract),
        $namespace: this.config.namespace,
        $entry: 'swap',
        $i: {maker, taker},
      },
    };
    // Time-bound the co-signed tx (the maker's leg cannot rest indefinitely).
    stampExpiry(tx.$tx as {$expire?: number});
    return tx;
  }

  /** Resolve a swap leg to the on-ledger input shape: ledger network code, L2 partition token key, raw amount. */
  private async resolveSwapLeg(
    leg: SwapLeg,
    label: string,
  ): Promise<{$stream: string; network: string; token: string; amount: string}> {
    if (!leg.identity) throw new Error(`Swap ${label} is missing an identity.`);
    const resolved = await this.resolveAssetLeg(leg.chain, leg.token, leg.amount, `swap ${label}`);
    return {$stream: leg.identity, ...resolved};
  }

  /**
   * Resolve an asset leg (chain + optional token + human amount) to the
   * on-ledger form: the ledger network code, the L2 PARTITION token key (the
   * normalised contract address, or '#native'), and the raw smallest-unit
   * amount. Token decimals come from the on-ledger registry, so an unknown
   * token is refused rather than scaled by a guess — the same rule
   * `transferOnLedger` and the co-sign swap apply.
   */
  private async resolveAssetLeg(
    chain: VarnirChainInput | VarnirLedgerCode,
    token: string | undefined,
    amount: string | number,
    label: string,
  ): Promise<{network: string; token: string; amount: string}> {
    const {ledgerCode, nativeDecimals} = chainConfig(chain);
    let tokenKey = NATIVE_TOKEN_KEY;
    let decimals = nativeDecimals;
    if (token) {
      const normalised = registryTokenKey(ledgerCode, token);
      const described = await this.getToken(ledgerCode, normalised);
      if (!described) {
        throw new VarnirError(
          'VALIDATION',
          `${token} is not in the token registry for ${chain}, so its decimals are unknown and the ${label} amount cannot be scaled safely.`,
        );
      }
      tokenKey = normalised;
      decimals = described.decimals;
    }
    return {network: ledgerCode, token: tokenKey, amount: toRawAmount(amount, decimals)};
  }

  /**
   * Add THIS client's signature to a swap tx. Each party signs on their own
   * client; a swap needs both the maker's and the taker's signature. Returns the
   * same tx with one more `$sigs` entry so it can be threaded to the other party
   * and then to `submitSwap`.
   */
  signSwap(tx: SwapTx): SwapTx {
    tx.$sigs[this.identity] = signPayload(tx.$tx, this.requireLedgerKey('signSwap'));
    return tx;
  }

  /** Submit a fully-signed swap tx (both parties have signed). Returns its umid. */
  async submitSwap(tx: SwapTx): Promise<{umid: string}> {
    const response = await sendToAnyNode(this.config.ledgerNodes, tx);
    if (!response.$umid) {
      throw new Error('The ledger accepted the swap but returned no transaction id to track it by.');
    }
    return {umid: response.$umid};
  }

  /**
   * Sign a RESTING ORDER off-ledger. The maker commits to giving `give` for
   * `want` until `expireMs`; a taker fills it later with `fillOrder` while the
   * maker is offline. No ledger transaction here — the returned `SignedOrder` is
   * posted to a matcher and carried, with its signature, inside the taker's
   * fill. Varnir.Swap verifies this signature in-contract against the maker's
   * own stream authorities, so a matcher can never alter the terms or steal.
   *
   * `orderHash` is computed exactly as the contract does (hex SHA-256 of
   * `JSON.stringify(order)`), so it is the stable id for cancelling the order or
   * detecting that it was filled. v1 is FULL-FILL only — a taker takes the whole
   * order; partial fills and a signed rate are a follow-up.
   */
  async createOrder(opts: CreateOrderOptions): Promise<SignedOrder> {
    const swapContract = this.config.contracts.swap;
    if (!swapContract) {
      throw new Error(
        'This network has no Varnir.Swap contract configured (config.contracts.swap). Deploy it and set its id in networks.ts before creating orders.',
      );
    }
    const give = await this.resolveAssetLeg(opts.give.chain, opts.give.token, opts.give.amount, 'order give');
    const want = await this.resolveAssetLeg(opts.want.chain, opts.want.token, opts.want.amount, 'order want');
    // Advisory phantom-order guard: a new order's `give` cannot exceed what is
    // still AVAILABLE (total minus what other open orders already reserve), or
    // one of them would be left unfillable. Best-effort - see assertWithinAvailable.
    await this.assertWithinAvailable(give.network, give.token, give.amount, 'createOrder');
    // Idempotency handle: a caller-supplied salt reproduces the same signed
    // bytes (and orderHash) on a retry; default is a fresh random salt.
    let salt: string;
    if (opts.salt !== undefined) {
      if (!/^(0x)?[0-9a-fA-F]+$/.test(opts.salt)) {
        throw new VarnirError('VALIDATION', 'createOrder: salt must be a hex string when supplied.');
      }
      salt = opts.salt;
    } else {
      salt = toHex(secp256k1.utils.randomPrivateKey());
    }
    // Field order here IS the signed message: the contract re-stringifies this
    // exact object (after a JSON round-trip, which preserves key order) to
    // verify the signature and recompute the hash, so it must not be reordered.
    // `domain` binds the order to this deployment (Low-1) - its contract id is
    // the bare id, matching this.transactions.$contract.substring(0,64) contract-side.
    const order = {
      maker: this.identity,
      give,
      want,
      expire: opts.expireMs,
      salt,
      domain: {namespace: this.config.namespace, contract: swapContract},
    };
    const sig = signPayload(order, this.requireLedgerKey('createOrder'));
    return {order, sig, orderHash: this.computeOrderHash(order)};
  }

  /**
   * The order hash exactly as Varnir.Swap computes it: hex SHA-256 of
   * `JSON.stringify(order)`. ActiveCrypto's `Hash.getHash(x, 'sha256')` is
   * `crypto.createHash('sha256').update(x).digest('hex')` — verified equal to
   * this, so the SDK and the (authoritative) contract agree on the marker key.
   */
  private computeOrderHash(order: unknown): string {
    const digest = sha256(new TextEncoder().encode(JSON.stringify(order)));
    return Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join('');
  }

  /**
   * Fill a maker's resting order. THIS client is the taker: it gives the order's
   * `want` leg, carries the maker (and the maker's signed order) in `$o`, signs
   * the transaction itself, and submits it. One ledger transaction settles both
   * legs or neither. Returns the settlement umid.
   *
   * PARTIAL FILLS: pass `opts.fillAmount` — a portion of the order's `want`, in
   * smallest units — to take only part of the order; the remainder stays resting
   * and can be filled again (by anyone) until it is complete or cancelled.
   * Omitting it fills the whole order (the default, unchanged). The maker's give
   * is pro-rata at the order's OWN signed rate: give·fillAmount/want. That must
   * divide evenly — a fillAmount that would leave a fractional smallest unit is
   * rejected here (fail-fast) and by the contract (authoritative), so no dust is
   * ever created. The `want` is what the maker signed; the fill amount is NOT
   * part of the signature, so a partial fill needs no new maker signature.
   *
   * A maker cannot fill its own order (that is a self-trade the contract also
   * rejects); this refuses it up front.
   *
   * TAKER LIMIT: pass `opts.minReceive` to set this fill's own floor - the
   * minimum amount of the order's GIVE asset (smallest units) this taker will
   * accept for the `want` it is spending. A fill always settles at the MAKER's
   * signed rate (never worse for the taker), so `minReceive` only ever rejects
   * a fill that would pay out LESS than that floor; it never changes the
   * settled rate itself. The contract (Varnir.Swap's voteFill) is what
   * enforces this — this method just validates the format and carries the
   * signed field. Omit it and the tx is byte-for-byte unchanged from before
   * this option existed (fully backward compatible).
   */
  async fillOrder(
    signed: SignedOrder,
    opts?: {fillAmount?: string; minReceive?: string},
  ): Promise<{umid: string}> {
    const swapContract = this.config.contracts.swap;
    if (!swapContract) {
      throw new Error(
        'This network has no Varnir.Swap contract configured (config.contracts.swap). Deploy it and set its id in networks.ts before filling orders.',
      );
    }
    if (signed.order.maker === this.identity) {
      throw new Error('You cannot fill your own order (maker and taker are the same identity).');
    }
    const {want, give} = signed.order;
    // Full fill unless a partial fillAmount is given. Fail-fast validation mirrors
    // the contract's rules (which remain authoritative, and additionally enforce
    // the on-ledger REMAINING want that this client cannot know locally).
    const fillWant = opts?.fillAmount ?? want.amount;
    if (!/^[0-9]+$/.test(String(fillWant))) {
      throw new Error('fillAmount must be a decimal integer string in smallest units.');
    }
    // BigInt(0), not the `0n` literal: this file is consumed as SOURCE by apps
    // whose tsconfig targets below ES2020, where a BigInt literal is a compile
    // error (TS2737). The BigInt() call compiles at any target.
    if (BigInt(fillWant) <= BigInt(0)) {
      throw new Error('fillAmount must be greater than 0.');
    }
    if (BigInt(fillWant) > BigInt(want.amount)) {
      throw new Error(`fillAmount ${fillWant} exceeds the order's want of ${want.amount}.`);
    }
    if ((BigInt(give.amount) * BigInt(fillWant)) % BigInt(want.amount) !== BigInt(0)) {
      throw new Error(
        `A partial fill of ${fillWant} does not divide the order evenly (give ${give.amount} / want ${want.amount}) — it would leave fractional-unit dust. Pick a fill amount where give×fill is divisible by want.`,
      );
    }
    // The taker's own limit floor for this fill, in the order's GIVE
    // partition (smallest units). Same format/positivity rule as fillAmount;
    // built as a separate optional field on $i.taker rather than merged into
    // the object literal below so an omitted minReceive leaves that object -
    // and therefore the signed tx bytes - identical to before this option
    // existed.
    let minReceiveRaw: string | undefined;
    if (opts?.minReceive !== undefined) {
      minReceiveRaw = String(opts.minReceive);
      if (!/^[0-9]+$/.test(minReceiveRaw)) {
        throw new Error('minReceive must be a decimal integer string in smallest units.');
      }
      if (BigInt(minReceiveRaw) <= BigInt(0)) {
        throw new Error('minReceive must be greater than 0.');
      }
    }
    const takerInput: {$stream: string; network: string; token: string; amount: string; minReceive?: string} = {
      $stream: this.identity,
      network: want.network,
      token: want.token,
      amount: String(fillWant),
    };
    if (minReceiveRaw !== undefined) {
      takerInput.minReceive = minReceiveRaw;
    }
    const tx = {
      $sigs: {} as Record<string, string>,
      $tx: {
        $contract: contractRef(swapContract),
        $namespace: this.config.namespace,
        $entry: 'fill',
        // The taker GIVES this fill's portion of the order's want leg, and signs.
        $i: {taker: takerInput},
        // The maker rides in $o (writable without the maker signing), carrying
        // its signed order for the contract to verify in-contract.
        $o: {maker: {$stream: signed.order.maker, order: signed.order, sig: signed.sig}},
      },
    };
    // Time-bound and make the tx unique BEFORE signing - see stampExpiry.
    stampExpiry(tx.$tx as {$expire?: number});
    tx.$sigs[this.identity] = signPayload(tx.$tx, this.requireLedgerKey('fillOrder'));

    const response = await sendToAnyNode(this.config.ledgerNodes, tx);
    if (!response.$umid) {
      throw new VarnirError('OUTCOME_UNKNOWN', 'The ledger accepted the fill but returned no transaction id to track it by.');
    }
    return {umid: response.$umid};
  }

  /**
   * Settle an AUTO-MATCH: BOTH parties rest as signed orders and THIS client is
   * the neutral submitter (the matcher). Neither party is live — each signed its
   * order off-ledger with `createOrder` — so both ride in `$o` (writable without
   * their signatures) and Varnir.Swap verifies BOTH order signatures in-contract.
   * Funds move ONLY by those two verified signatures; this client authorises the
   * tx submission, never any fund movement, so only the traders' signatures move funds.
   *
   * SAME-RATE, NOT SAME-AMOUNT. The two orders must be opposite counterparts
   * in the same assets and at an identical price, checked below by exact
   * integer cross-multiplication. Their AMOUNTS MAY DIFFER: the contract
   * fills the smaller open side and rests the remainder.
   *
   * This comment used to say "v1 is FULL-FILL only: the two orders must be
   * exact counterparts", which the code eight lines down has contradicted
   * since partial matching shipped. It is called out rather than quietly
   * corrected because that claim had been copied into the roadmap, and a
   * doc comment sitting directly above the code it misdescribes is the
   * easiest kind of stale to believe.
   *
   * The contract is authoritative; the checks here fail fast on an obviously
   * non-matching pair. Returns the settlement umid.
   */
  async matchOrders(a: SignedOrder, b: SignedOrder): Promise<{umid: string}> {
    const swapContract = this.config.contracts.swap;
    if (!swapContract) {
      throw new Error(
        'This network has no Varnir.Swap contract configured (config.contracts.swap). Deploy it and set its id in networks.ts before matching orders.',
      );
    }
    if (a.order.maker === b.order.maker) {
      throw new Error('Cannot match two orders from the same identity (self-trade).');
    }
    // Same-rate opposite counterparts: a.give and b.want are the same asset,
    // a.want and b.give are the same asset, and the price is identical
    // (a.want*b.want == a.give*b.give, exact integer). Amounts may differ - the
    // contract fills the smaller open side and rests the remainder. Fail-fast
    // only; Varnir.Swap's voteMatch is authoritative (and enforces the on-ledger
    // remaining). Mirrors the minigate's matcher.ts isSameRateCounterpart.
    const sameAsset = (
      x: {network: string; token: string},
      y: {network: string; token: string},
    ): boolean => x.network === y.network && x.token === y.token;
    if (!sameAsset(a.order.give, b.order.want) || !sameAsset(a.order.want, b.order.give)) {
      throw new Error('Orders do not match: a.give/b.want and a.want/b.give must be the same assets.');
    }
    if (
      BigInt(a.order.want.amount) * BigInt(b.order.want.amount) !==
      BigInt(a.order.give.amount) * BigInt(b.order.give.amount)
    ) {
      throw new Error('Orders do not match: different price (only same-rate orders match).');
    }
    const tx = {
      $sigs: {} as Record<string, string>,
      $tx: {
        $contract: contractRef(swapContract),
        $namespace: this.config.namespace,
        $entry: 'match',
        // This client is the neutral submitter: it signs the tx, is NOT debited
        // or credited, and its authorities authorise no fund movement.
        $i: {submitter: {$stream: this.identity}},
        // Both parties ride in $o (writable without their signatures), each
        // carrying its own signed order for the contract to verify in-contract.
        $o: {
          a: {$stream: a.order.maker, order: a.order, sig: a.sig},
          b: {$stream: b.order.maker, order: b.order, sig: b.sig},
        },
      },
    };
    // Time-bound and make the tx unique BEFORE signing - see stampExpiry.
    stampExpiry(tx.$tx as {$expire?: number});
    tx.$sigs[this.identity] = signPayload(tx.$tx, this.requireLedgerKey('matchOrders'));

    const response = await sendToAnyNode(this.config.ledgerNodes, tx);
    if (!response.$umid) {
      throw new Error('The ledger accepted the match but returned no transaction id to track it by.');
    }
    return {umid: response.$umid};
  }

  /**
   * Cancel one of this identity's resting orders — an instant, provable cancel
   * independent of the order's expiry. Marks the order hash consumed on this
   * maker's own state; any later fill carrying that order is then rejected. Safe
   * after a fill: the contract leaves a completed fill's marker untouched.
   *
   * A prediction-market order's hash is refused (see below). That check reads
   * the gateways' book for at most CANCEL_BOOK_LOOKUP_MS; a caller that knows
   * the hash is its own exchange order (it posted it with createOrder) passes
   * `{exchangeOrder: true}` to skip the read.
   *
   * `order` (optional) is the signed order itself, as createOrder returned it. It is sent as `$i.maker.order`; the
   * contract checks it hashes to `orderHash` and records its `expire` on the marker, so the marker is pruned a day
   * after the order expires. Without it the cancel is hash-only and its marker stays for ever. An order that does not
   * hash to `orderHash` is refused here, before signing.
   */
  async cancelOrder(orderHash: string, opts: {exchangeOrder?: boolean; order?: object} = {}): Promise<{umid: string}> {
    const swapContract = this.config.contracts.swap;
    if (!swapContract) {
      throw new Error(
        'This network has no Varnir.Swap contract configured (config.contracts.swap). Deploy it and set its id in networks.ts before cancelling orders.',
      );
    }
    // A prediction-market order's marker lives on Varnir.Markets (`mko[hash]`), not Varnir.Swap's `orders[hash]`: the
    // ledger would accept this cancel and the market order would stay live. Refuse one the book shows is a market
    // order. Best effort and bounded: a book that cannot be read within CANCEL_BOOK_LOOKUP_MS does not block cancelling
    // an exchange order.
    const booked = !opts.exchangeOrder && /^[0-9a-f]{64}$/.test(orderHash) ? await bookLookup(this.config.gateways, orderHash) : null;
    if (booked !== null && readMarketOrder(booked) !== null) {
      throw new VarnirError(
        'VALIDATION',
        `Order ${orderHash} is a prediction-market order, not an exchange order: cancel it with the markets cancel (client.markets.cancelOrder). This cancel writes the exchange's marker, which would leave a market order live.`,
      );
    }
    if (opts.order !== undefined && this.computeOrderHash(opts.order) !== orderHash) {
      throw new VarnirError('VALIDATION', `cancelOrder: the order given does not hash to ${orderHash}.`);
    }
    const tx = {
      $sigs: {} as Record<string, string>,
      $tx: {
        $contract: contractRef(swapContract),
        $namespace: this.config.namespace,
        $entry: 'cancel',
        // The maker signs its own cancel (an input, so the ledger requires it).
        $i: {maker: {$stream: this.identity, orderHash, ...(opts.order !== undefined ? {order: opts.order} : {})}},
      },
    };
    // Time-bound and make the tx unique BEFORE signing - see stampExpiry.
    stampExpiry(tx.$tx as {$expire?: number});
    tx.$sigs[this.identity] = signPayload(tx.$tx, this.requireLedgerKey('cancelOrder'));

    const response = await sendToAnyNode(this.config.ledgerNodes, tx);
    if (!response.$umid) {
      throw new Error('The ledger accepted the cancel but returned no transaction id to track it by.');
    }

    // Best-effort fan-out: the cancel above already committed the terminal
    // marker ON-LEDGER, so the order can never be filled from this point on —
    // this is purely a propagation speed-up, telling every gateway to drop it
    // from its in-memory book NOW rather than waiting for that gateway's own
    // periodic sweep (bounded by ORDER_MARKER_RECHECK_MS, up to ~30s). A
    // gateway that is down, slow, or never reached does not fail the cancel —
    // its sweep remains the backstop, and this cancel already succeeded.
    // Read-after-write (v5 audit §4.2 #6), tolerates lag: a gateway that has
    // not yet written the cancel answers "not-terminal" and keeps the order
    // until its sweep; a match against it is refused on the ledger.
    try {
      await this.pruneOrder(orderHash);
    } catch {
      // non-fatal, see above
    }

    return {umid: response.$umid};
  }

  // ── Order proposals: approval and hold (treasury trading design, 5.14) ──
  // An order that needs a second key's approval - a treasury identity's
  // non-owner key over `requiresTreasury`, or a key over its own
  // `coSignOver` - is raised on the ledger with Varnir.Swap `proposeOrder`.
  // A different key with stake 80 or more approves it with `approveOrder`,
  // which moves the whole give out of the balance into a hold on this
  // identity's own stream; the gateways then book it and it settles from the
  // hold, in parts, up to its signed maximum, price and expiry. This is CoW
  // Protocol's pre-signed order (setPreSignature) with Varnir's
  // propose/confirm in front of it.

  /**
   * Sign an order and place it: posted to every gateway's book when it can
   * trade on this key's own signature, or raised for approval
   * (`proposeOrder`) when it needs a second key's - in the same way `send()`
   * returns a proposal for a held transfer. Check `status`. Whether approval
   * is needed is read from this identity's state and this key's policy; the
   * contract stays the authority.
   *
   * When this client judged that no approval was needed but the gateways
   * refuse the order with APPROVAL_REQUIRED (state changed between the read
   * and the post, say), it raises THAT signed order for approval once and
   * returns `awaiting_approval` - the way `send()` returns a proposal when
   * the ledger holds a transfer. It does not retry again after that. The same
   * when one gateway asked for approval and another did not answer: the
   * proposal names the same order, so it settles once whatever that one booked.
   */
  async placeOrder(opts: CreateOrderOptions): Promise<PlacedOrder> {
    if (await this.orderNeedsApprovalFor(opts)) return this.proposeOrder(opts);
    const signed = await this.createOrder(opts);
    try {
      await this.postOrder(signed);
    } catch (error) {
      if (!(error instanceof VarnirError)) throw error;
      if (error.code === 'TREASURY_GATED') return this.submitOrderProposal(signed);
      if (error.cause instanceof VarnirError && error.cause.code === 'TREASURY_GATED') {
        try {
          return await this.submitOrderProposal(signed);
        } catch (proposal) {
          // A refused proposal does not settle whether the order is on a book.
          throw proposal instanceof VarnirError && proposal.code === 'OUTCOME_UNKNOWN' ? proposal : error;
        }
      }
      throw error;
    }
    return {...signed, status: 'posted'};
  }

  /** Whether this key's order giving `opts.give` needs a second key's approval (order-proposals.ts orderNeedsApproval). */
  private async orderNeedsApprovalFor(opts: CreateOrderOptions): Promise<boolean> {
    const give = await this.resolveAssetLeg(opts.give.chain, opts.give.token, opts.give.amount, 'order give');
    const ownWireKey = onWirePublicKey(this.requireLedgerKeyPublic('placeOrder')).publicKey;
    const [keys, stream] = await Promise.all([this.listLedgerKeys(), this.getIdentityStream()]);
    const own = keys.find((k) => samePublicKey(k.publicKey, ownWireKey));
    if (!own) return false;
    return orderNeedsApproval(stream as {hasTreasury?: unknown; requiresTreasury?: unknown}, own, give);
  }

  /** This client's own public key, after requireLedgerKey has checked there is one. */
  private requireLedgerKeyPublic(action: string): string {
    this.requireLedgerKey(action);
    return this.publicKeyHex as string;
  }

  /**
   * Raise an order for approval (Varnir.Swap `proposeOrder`): sign it as
   * `createOrder` does and record it on the ledger as a proposal. Moves and
   * holds nothing. The order's `expireMs` must be at most 7 days away; the
   * proposal itself can be approved for 24 hours. Returns the proposal id.
   */
  async proposeOrder(opts: CreateOrderOptions): Promise<AwaitingApprovalOrder> {
    this.requireSwapContract('proposing orders');
    return this.submitOrderProposal(await this.createOrder(opts));
  }

  /** Submits Varnir.Swap `proposeOrder` for an order this client has already signed. */
  private async submitOrderProposal(signed: SignedOrder): Promise<AwaitingApprovalOrder> {
    const swapContract = this.requireSwapContract('proposing orders');
    const tx = {
      $sigs: {} as Record<string, string>,
      $tx: {
        $contract: contractRef(swapContract),
        $namespace: this.config.namespace,
        $entry: 'proposeOrder',
        // The proposing key signs both the order and this transaction; the
        // contract requires the two to be the same key.
        $i: {maker: {$stream: this.identity, order: signed.order, sig: signed.sig}},
      },
    };
    stampExpiry(tx.$tx as {$expire?: number});
    tx.$sigs[this.identity] = signPayload(tx.$tx, this.requireLedgerKey('proposeOrder'));
    const response = await sendToAnyNode(this.config.ledgerNodes, tx);
    if (!response.$umid) {
      throw new Error('The ledger accepted the order proposal but returned no transaction id to track it by.');
    }
    const reply = (response.$responses ?? []).find(
      (r): r is {proposal: string; expiresAt?: string} =>
        !!r && typeof r === 'object' && typeof (r as {proposal?: unknown}).proposal === 'string',
    );
    const proposal = reply?.proposal ?? response.$streams?.new?.[0]?.id;
    if (!proposal) {
      throw new VarnirError(
        'OUTCOME_UNKNOWN',
        `Order proposal ${response.$umid} COMMITTED, but the ledger named no proposal stream. Do NOT resend: ` +
          `check listPendingOrderApprovals() once the gateways catch up.`,
        {committedUmid: response.$umid},
      );
    }
    return {...signed, status: 'awaiting_approval', proposal, umid: response.$umid, expiresAt: reply?.expiresAt ?? null};
  }

  /** An order proposal by its stream id, or null when that stream is not one. */
  async getOrderProposal(id: string): Promise<OrderProposal | null> {
    return orderProposalFromDoc(id, await this.readStreamDoc(id));
  }

  /**
   * Order proposals on this identity waiting for an approving key. Read off
   * the identity's own `pendingOrderApprovals` and checked against each
   * proposal stream, so one already approved or voided is not reported.
   */
  async listPendingOrderApprovals(): Promise<PendingOrderApproval[]> {
    const stream = (await this.getIdentityStream()) as {pendingOrderApprovals?: Record<string, Record<string, unknown>>};
    const entries = Object.entries(stream.pendingOrderApprovals ?? {});
    const checked = await Promise.all(
      entries.map(async ([id, summary]) => {
        const proposal = await this.getOrderProposal(id).catch(() => null);
        if (!proposal || proposal.approved || proposal.voided) return null;
        const leg = (v: unknown) => (v && typeof v === 'object' ? (v as PendingOrderApproval['give']) : null);
        return {
          id,
          orderHash: proposal.orderHash,
          give: leg(summary.give) ?? proposal.order.give,
          want: leg(summary.want) ?? proposal.order.want,
          expire: Number.isFinite(Number(proposal.order.expire)) ? Number(proposal.order.expire) : null,
          proposedBy: proposal.proposedBy,
          at: proposal.at,
          expiresAt: proposal.expiresAt,
          isExpired: proposal.isExpired,
        } satisfies PendingOrderApproval;
      }),
    );
    return checked.filter((entry): entry is PendingOrderApproval => entry !== null);
  }

  /**
   * Approve an order proposal (Varnir.Swap `approveOrder`). This moves the
   * order's whole give from the balance into a hold on this identity's
   * stream and lets the gateways book it. Needs a key with stake 80 or more
   * that is not read-only or off-ledger and did not raise the proposal, and
   * the transaction is signed by that one key alone. Checked here first;
   * the contract is the enforcement, and also refuses when the balance does
   * not cover the order or the proposer's period cap would be exceeded.
   */
  async approveOrder(proposalId: string): Promise<{proposal: string; orderHash: string; umid: string}> {
    const swapContract = this.requireSwapContract('approving orders');
    const proposal = await this.getOrderProposal(proposalId);
    if (!proposal) throw new VarnirError('NOT_FOUND', `${proposalId} is not an order proposal on this network.`);
    if (proposal.approved) {
      throw new VarnirError('ALREADY_SETTLED', `Order proposal ${proposalId} was already approved by ${proposal.approvedBy}.`);
    }
    if (proposal.voided) {
      throw new VarnirError('ALREADY_SETTLED', `Order proposal ${proposalId} was voided by ${proposal.voidedBy} and cannot be approved.`);
    }
    if (proposal.isExpired) {
      throw new VarnirError(
        'EXPIRED',
        isInstantPast(proposal.expiresAt, Date.now())
          ? `Order proposal ${proposalId} can no longer be approved: its approval window ended${proposal.expiresAt ? ` at ${proposal.expiresAt}` : ''}. Void it, or raise it again.`
          : `Order proposal ${proposalId} can no longer be approved: the order itself has expired. Void it.`,
      );
    }
    const ownWireKey = onWirePublicKey(this.requireLedgerKeyPublic('approveOrder')).publicKey;
    const ownKey = (await this.listLedgerKeys()).find((k) => samePublicKey(k.publicKey, ownWireKey));
    if (!VarnirClient.hasTreasuryAuthority(ownKey) || ownKey!.isExpired) {
      throw new VarnirError(
        'NOT_OWNER',
        `This key cannot approve order proposal ${proposalId}: approving needs a live key with stake >= 80 that is not read-only or off-ledger, and this key ${
          ownKey ? `has role '${ownKey.role}' at stake ${ownKey.stake}${ownKey.isExpired ? ' and has expired' : ''}` : 'is not attached to this identity at all'
        }.`,
      );
    }
    if (proposal.proposedBy && proposal.proposedBy === VarnirClient.keyHashHex({public: ownWireKey})) {
      throw new VarnirError(
        'TREASURY_GATED',
        `Cannot verify your own proposal: ${proposalId} was raised by this same key. Approve it with a different key.`,
      );
    }
    const tx = {
      $sigs: {} as Record<string, string>,
      $tx: {
        $contract: contractRef(swapContract),
        $namespace: this.config.namespace,
        $entry: 'approveOrder',
        $i: {maker: {$stream: this.identity}},
        // The terms are re-read by the contract from this stream; nothing
        // about them is sent.
        $o: {proposal: {$stream: proposalId}},
      },
    };
    stampExpiry(tx.$tx as {$expire?: number});
    tx.$sigs[this.identity] = signPayload(tx.$tx, this.requireLedgerKey('approveOrder'));
    const response = await sendToAnyNode(this.config.ledgerNodes, tx);
    if (!response.$umid) {
      throw new Error('The ledger accepted the approval but returned no transaction id to track it by.');
    }
    return {proposal: proposalId, orderHash: proposal.orderHash, umid: response.$umid};
  }

  /**
   * Retire an unapproved order proposal (Varnir.Swap `voidOrder`). Open to
   * the key that raised it, or any key with stake 80 or more that is not
   * read-only or off-ledger; allowed after it expires. Moves nothing. An
   * approved order is cancelled with `cancelOrder` instead, which also
   * returns what is left in its hold.
   */
  async voidOrderProposal(proposalId: string): Promise<{proposal: string; umid: string}> {
    const swapContract = this.requireSwapContract('voiding order proposals');
    const proposal = await this.getOrderProposal(proposalId);
    if (!proposal) throw new VarnirError('NOT_FOUND', `${proposalId} is not an order proposal on this network.`);
    if (proposal.approved) {
      throw new VarnirError(
        'ALREADY_SETTLED',
        `Order proposal ${proposalId} was already approved. Cancel the order with cancelOrder('${proposal.orderHash}') instead.`,
      );
    }
    if (proposal.voided) {
      throw new VarnirError('ALREADY_SETTLED', `Order proposal ${proposalId} was already voided by ${proposal.voidedBy}.`);
    }
    const ownWireKey = onWirePublicKey(this.requireLedgerKeyPublic('voidOrderProposal')).publicKey;
    const isProposer = !!proposal.proposedBy && proposal.proposedBy === VarnirClient.keyHashHex({public: ownWireKey});
    const ownKey = (await this.listLedgerKeys()).find((k) => samePublicKey(k.publicKey, ownWireKey));
    const readOrOffledger = ownKey && (ownKey.role === 'readonly' || ownKey.role === 'offledger');
    if (readOrOffledger || (!isProposer && !VarnirClient.hasTreasuryAuthority(ownKey))) {
      throw new VarnirError(
        'NOT_OWNER',
        `This key cannot void order proposal ${proposalId}: voiding needs the key that raised it or a key with stake >= 80, never a read-only or off-ledger key, and this key ${
          ownKey ? `has role '${ownKey.role}' at stake ${ownKey.stake}` : 'is not attached to this identity at all'
        }.`,
      );
    }
    const tx = {
      $sigs: {} as Record<string, string>,
      $tx: {
        $contract: contractRef(swapContract),
        $namespace: this.config.namespace,
        $entry: 'voidOrder',
        $i: {maker: {$stream: this.identity}},
        $o: {proposal: {$stream: proposalId}},
      },
    };
    stampExpiry(tx.$tx as {$expire?: number});
    tx.$sigs[this.identity] = signPayload(tx.$tx, this.requireLedgerKey('voidOrderProposal'));
    const response = await sendToAnyNode(this.config.ledgerNodes, tx);
    if (!response.$umid) {
      throw new Error('The ledger accepted the void but returned no transaction id to track it by.');
    }
    return {proposal: proposalId, umid: response.$umid};
  }

  /**
   * Return an approved order's hold to its owner's balance (Varnir.Swap
   * `release`), once the order can no longer settle: closed, expired, its
   * proposing key gone, or moved by social recovery. Permissionless - this
   * client only submits it, and the contract credits nobody but `owner`
   * (this identity by default). The gateways sweep these themselves; this is
   * for not waiting on them.
   */
  async releaseOrderHold(orderHash: string, owner: string = this.identity): Promise<{umid: string}> {
    const swapContract = this.requireSwapContract('releasing order holds');
    const tx = {
      $sigs: {} as Record<string, string>,
      $tx: {
        $contract: contractRef(swapContract),
        $namespace: this.config.namespace,
        $entry: 'release',
        $i: {submitter: {$stream: this.identity}},
        $o: {owner: {$stream: owner, orderHash}},
      },
    };
    stampExpiry(tx.$tx as {$expire?: number});
    tx.$sigs[this.identity] = signPayload(tx.$tx, this.requireLedgerKey('releaseOrderHold'));
    const response = await sendToAnyNode(this.config.ledgerNodes, tx);
    if (!response.$umid) {
      throw new Error('The ledger accepted the release but returned no transaction id to track it by.');
    }
    return {umid: response.$umid};
  }

  /** The configured Varnir.Swap contract id, or the same clear error the other exchange methods give. */
  private requireSwapContract(action: string): string {
    const swapContract = this.config.contracts.swap;
    if (!swapContract) {
      throw new Error(
        `This network has no Varnir.Swap contract configured (config.contracts.swap). Deploy it and set its id in networks.ts before ${action}.`,
      );
    }
    return swapContract;
  }

  /**
   * Ask every gateway to re-check ONE order's on-ledger maker marker right now
   * and drop it from its in-memory book if the ledger confirms it TERMINAL
   * (cancelled or fully filled) — the fan-out `cancelOrder` performs
   * automatically after its own cancel commits. Exposed standalone too, so a
   * filled-order case (e.g. after a direct `fillOrder`/`marketOrder` settles)
   * can trigger the same fast propagation without waiting for the sweep.
   *
   * Best-effort and fire-safe by construction on the gateway side (see
   * minigate's `/order/prune` route doc comment: it only ever prunes a
   * LEDGER-confirmed terminal order, never a live one) — a gateway that
   * rejects, times out, or is unreachable is silently ignored
   * (`Promise.allSettled`, no result surfaced); each gateway's own periodic
   * sweep is the backstop.
   */
  async pruneOrder(orderHash: string): Promise<void> {
    const body = JSON.stringify({orderHash});
    await Promise.allSettled(
      this.config.gateways.map(async (baseUrl) => {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 10_000);
        try {
          await fetch(`${baseUrl.replace(/\/$/, '')}/order/prune`, {
            method: 'POST',
            // text/plain to stay a CORS-simple request (no preflight) — same
            // reasoning as postOrder/gateway-get.ts's gatewayPost.
            headers: {'content-type': 'text/plain'},
            body,
            signal: controller.signal,
          });
        } finally {
          clearTimeout(timer);
        }
      }),
    );
  }

  /**
   * Post a signed resting order to EVERY gateway's matcher (client fan-out),
   * so whichever gateway ends up pairing it already has it. Uses
   * Promise.allSettled and succeeds if AT LEAST ONE gateway accepts — a matcher
   * that is down, or has its matcher disabled, simply doesn't count. The order
   * is a public signed artifact; the contract, not the gateway, is the
   * authority on its signature and the maker's balance at match time.
   *
   * Not routed through gatewayPost, which stops at the first gateway that
   * answers — a resting order wants to reach them all.
   */
  async postOrder(signed: SignedOrder): Promise<void> {
    const body = JSON.stringify({
      order: signed.order,
      sig: signed.sig,
      orderHash: signed.orderHash,
    });

    // A gateway that answered did not book the order; one that did not answer may have.
    let answered = 0;
    const results = await Promise.allSettled(
      this.config.gateways.map(async (baseUrl) => {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 20_000);
        try {
          const response = await fetch(`${baseUrl.replace(/\/$/, '')}/order`, {
            method: 'POST',
            // text/plain to stay a CORS-simple request (no preflight) — same
            // reasoning as gateway-get.ts's gatewayPost.
            headers: {'content-type': 'text/plain'},
            body,
            signal: controller.signal,
          });
          if (!response.ok) {
            // A 5xx can come from a proxy in front of a gateway that did book it.
            if (response.status < 500) answered++;
            throw new Error(`gateway /order responded ${response.status}`);
          }
          const text = await response.text();
          let parsed: unknown = null;
          try {
            parsed = JSON.parse(text);
          } catch {
            // Not a gateway's answer; refused below.
          }
          const status = parsed && typeof parsed === 'object' ? (parsed as {status?: unknown}).status : undefined;
          if (status === 'fail') {
            answered++;
            // The gateway's open-orders plan cap (minigate order-plan-gate.ts).
            const planRefusal = parsePlanLimit(parsed);
            if (planRefusal) throw new VarnirError('PLAN_LIMIT', planRefusal.error, {planLimit: planRefusal});
            // The gateway's approval gate (treasury trading 5.13): this order
            // needs a second key's approval before it can rest. See placeOrder.
            if ((parsed as {code?: string}).code === 'APPROVAL_REQUIRED') {
              throw new VarnirError('TREASURY_GATED', (parsed as {error?: string}).error || 'Order needs approval');
            }
            throw new Error((parsed as {error?: string}).error || 'order rejected');
          }
          // Only "ok" says it is booked; anything else (a proxy's page) says nothing.
          if (status !== 'ok') throw new Error('gateway /order gave no readable answer');
          return parsed;
        } finally {
          clearTimeout(timer);
        }
      }),
    );

    if (!results.some((r) => r.status === 'fulfilled')) {
      const reasons = results
        .map((r) => (r.status === 'rejected' ? (r.reason instanceof Error ? r.reason.message : String(r.reason)) : ''))
        .filter(Boolean)
        .join('; ');
      const refused = results.map((r) => (r.status === 'rejected' ? r.reason : null)).filter((e): e is VarnirError => e instanceof VarnirError);
      const refusal = refused.find((e) => e.code === 'PLAN_LIMIT') ?? refused.find((e) => e.code === 'TREASURY_GATED');
      if (results.length === 0) throw new VarnirError('NODE_UNREACHABLE', 'No gateway to post the order to.', {retryable: true});
      // Any gateway that did not answer may have booked it, whatever the others said; placing it again signs a second order.
      if (answered < results.length) {
        throw new VarnirError('NODE_UNREACHABLE', `The order may be resting: not every gateway answered. Check your open orders before placing it again. ${reasons}`, {
          retryable: false,
          cause: refusal,
        });
      }
      throw refusal ?? new Error(`No gateway accepted the order. ${reasons}`);
    }
  }

  /**
   * Read the resting order book for browsing, from the first gateway that
   * answers (expired orders already filtered out gateway-side). `sig` is
   * usually absent — see OrderBookEntry. The book holds prediction-market
   * orders too (a leg on network `market`); `client.markets.getOrderBook`
   * reads one market's.
   */
  async getOrderBook(): Promise<OrderBookEntry[]> {
    // /book/orders first: on 2026-10-20 the one-segment /orders answered the
    // ledger's LEVEL_NOT_FOUND without reaching the gateway's handler. An older
    // gateway has no /book/orders, so fall back to /orders when it is not a list.
    const book = await gatewayGet<OrderBookEntry[]>(this.config.gateways, '/book/orders').catch(() => null);
    if (Array.isArray(book)) return book;
    const legacy = await gatewayGet<OrderBookEntry[]>(this.config.gateways, '/orders');
    return Array.isArray(legacy) ? legacy : [];
  }

  /**
   * One order's standing on the gateways (`POST /order/status`), exchange or market: `resting` (an exchange order
   * with `filledWant`, a market order with `filledShares`, so far), `refused` with the ledger's reason (the matcher
   * no longer tries it), or `not-present` when no gateway holds it. This is how a maker learns why an order left the
   * book without filling.
   */
  async getOrderStatus(orderHash: string): Promise<MarketOrderStatus & {filledWant?: string}> {
    return orderStatusFromGateways(this.config.gateways, orderHash);
  }

  /**
   * This identity's own resting orders on the book (`getOrderBook` filtered by maker). Each carries `kind`:
   * `'exchange'` (Varnir.Swap; cancel with `cancelOrder`) or `'market'` (a prediction-market order, a leg on network
   * `market`; cancel with `client.markets.cancelOrder`). The two cancels write different markers, so never mix them.
   */
  async listMyOrders(): Promise<Array<OrderBookEntry & {kind: 'exchange' | 'market'}>> {
    return (await this.getOrderBook())
      .filter((entry) => entry.order?.maker === this.identity)
      .map((entry) => ({...entry, kind: entry.order.give?.network === 'market' || entry.order.want?.network === 'market' ? ('market' as const) : ('exchange' as const)}));
  }

  /**
   * Fill immediately against the best-priced resting order(s) that CROSS this
   * taker, instead of resting a new order and waiting for a match. This
   * client spends up to `give.amount` of `give` for `wantAsset`, at whatever
   * rate the book currently offers — bounded below by `maxSlippageBps`.
   *
   * CROSSING: mirrors the same BigInt relation the minigate's matcher.ts's
   * isCrossableCounterpart uses (itself a mirror of Varnir.Swap's voteMatch):
   * for a resting maker order A and an incoming order B on the opposite side
   * (A.give≡B.want, A.want≡B.give), the pair crosses when
   * `A.want.amount * B.want.amount <= A.give.amount * B.give.amount`. A market
   * order sets NO floor on what it wants back — it is willing to pay any rate
   * — which is exactly B.want.amount = 0 in that relation; the right-hand side
   * is never negative, so the inequality always holds. In other words, every
   * resting order on the matching asset pair crosses a pure market taker —
   * only the RATE differs between them, which is what ranking below is for.
   *
   * RANKING: candidates are ordered by the maker's own signed rate — most
   * `wantAsset` (order.give) per unit of `give` spent (order.want) — highest
   * first, cross-multiplied (no division, no float): order A ranks above B
   * when `A.give.amount * B.want.amount > B.give.amount * A.want.amount`. Ties
   * break by earliest `receivedAt` (price-time priority, same as the matcher).
   *
   * SELECTION (v1 — single order, documented tradeoff): this fills AT MOST
   * ONE resting order per call, the best-ranked one that can accept a
   * non-trivial fill, rather than walking the book across several makers.
   * Multi-order sweeps introduce more failure surface (N separate ledger txs,
   * a slippage floor that must be split sensibly across differing per-order
   * rates) for a benefit — filling a bit more in one call — the caller can get
   * anyway by calling marketOrder again against the refreshed book. If the
   * chosen order's own remaining `want` is smaller than `give.amount`, the
   * unfilled remainder is reported back (`unfilledGive`) rather than swept
   * into a second order.
   *
   * FILL AMOUNT (BigInt-exact, no dust): fillOrder requires
   * `order.give.amount * fillWant` to divide evenly by `order.want.amount`.
   * This picks the LARGEST fillWant that is (a) no more than `give.amount`,
   * (b) no more than the order's own `want.amount`, and (c) an exact multiple
   * of `order.want.amount / gcd(order.give.amount, order.want.amount)` — the
   * smallest step that always divides evenly. If that step is larger than
   * what's available (a tiny remaining amount against a coarse rate), this
   * order contributes nothing and the next-best candidate is tried instead.
   *
   * SLIPPAGE FLOOR: `minReceive` is computed from the CHOSEN order's own exact
   * fillGive (give.amount * fillWant / want.amount — deterministic, since a
   * resting order's rate cannot change) minus `maxSlippageBps` (default 50 =
   * 0.5%), floor-rounded: `fillGive * (10000 - bps) / 10000`. It is then
   * carried into `fillOrder` so the CONTRACT — not this client — is what
   * actually rejects an unacceptable fill.
   *
   * `fillOrder` needs the maker's signature, which minigate's `/orders` now
   * includes (see OrderBookEntry), so this direct-fill path works against the
   * live gateway. If a client is ever pointed at an older gateway that omits
   * `sig`, a crossing order without one is treated as unusable and a DISTINCT
   * error is thrown (not "no crossing liquidity", which would be misleading) —
   * see the thrown message.
   *
   * `wantAsset.network` and `give.chain` both accept either the chain alias
   * (`sep`, `niles`) or the ledger code (`SEP`, `TRX-NILE`) — normalised with
   * `toLedgerCode`/`chainConfig` respectively, so neither traps a caller on
   * the alias/ledger-code distinction.
   *
   * Throws if no resting order crosses at all, if crossing orders exist but
   * none carries the signature this method needs to fill it, or if the
   * available crossing orders are all too small (relative to their own rate)
   * to accept any dust-free fill.
   */
  async marketOrder(opts: {
    give: OrderLeg;
    wantAsset: {network: string; token?: string};
    maxSlippageBps?: number;
  }): Promise<MarketOrderResult> {
    const swapContract = this.config.contracts.swap;
    if (!swapContract) {
      throw new Error(
        'This network has no Varnir.Swap contract configured (config.contracts.swap). Deploy it and set its id in networks.ts before placing market orders.',
      );
    }
    const bps = opts.maxSlippageBps ?? DEFAULT_MARKET_SLIPPAGE_BPS;
    if (!Number.isInteger(bps) || bps < 0 || bps >= 10_000) {
      throw new Error('maxSlippageBps must be an integer in [0, 10000) (basis points, 10000 = 100%).');
    }

    // Normalise to the ledger code the book stores (chainConfig's ledgerCode),
    // so wantAsset.network accepts either the alias ('sep') or the ledger code
    // ('SEP') — idempotent on a ledger code, and consistent with give.chain.
    // Resolved before the give leg, so an invalid want token is refused before any registry read.
    const wantNetwork = toLedgerCode(opts.wantAsset.network);
    const wantToken = opts.wantAsset.token ? registryTokenKey(wantNetwork, opts.wantAsset.token) : NATIVE_TOKEN_KEY;
    const giveLeg = await this.resolveAssetLeg(opts.give.chain, opts.give.token, opts.give.amount, 'market order give');
    const budget = BigInt(giveLeg.amount);

    const book = await this.getOrderBook();
    const now = Date.now();
    const candidates = book.filter(
      (entry) =>
        entry.order.maker !== this.identity && // no self-trade, mirrors fillOrder
        entry.order.expire > now && // defensive — the gateway is expected to filter this already
        entry.order.want.network === giveLeg.network &&
        entry.order.want.token === giveLeg.token &&
        entry.order.give.network === wantNetwork &&
        entry.order.give.token === wantToken,
    );
    // Best price first: highest give-per-want ratio for the taker, i.e.
    // A.give*B.want > B.give*A.want ⇒ A ranks above B (cross-multiplied, no
    // division). Ties break by earliest receivedAt (price-time priority).
    candidates.sort((a, b) => {
      const cross =
        BigInt(a.order.give.amount) * BigInt(b.order.want.amount) -
        BigInt(b.order.give.amount) * BigInt(a.order.want.amount);
      if (cross > BigInt(0)) return -1;
      if (cross < BigInt(0)) return 1;
      return a.receivedAt - b.receivedAt;
    });

    if (candidates.length === 0) {
      throw new Error(
        `No crossing liquidity available: no resting order gives ${wantNetwork}/${wantToken} for ${giveLeg.network}/${giveLeg.token}.`,
      );
    }

    let sawUnsigned = false;
    let sawRaced = false;
    for (const candidate of candidates) {
      if (!candidate.sig) {
        sawUnsigned = true;
        continue;
      }
      const orderGive = BigInt(candidate.order.give.amount);
      const orderWant = BigInt(candidate.order.want.amount);
      const step = orderWant / bigIntGcd(orderGive, orderWant);
      const cappedWant = budget < orderWant ? budget : orderWant;
      const fillWant = (cappedWant / step) * step;
      if (fillWant <= BigInt(0)) continue; // too little budget to fill this order without dust — try the next

      const fillGive = (orderGive * fillWant) / orderWant; // exact, since fillWant is a multiple of step
      const minReceive = (fillGive * (BPS_DENOMINATOR - BigInt(bps))) / BPS_DENOMINATOR;

      try {
        const {umid} = await this.fillOrder(
          {order: candidate.order, sig: candidate.sig, orderHash: candidate.orderHash},
          {fillAmount: fillWant.toString(), minReceive: minReceive.toString()},
        );
        return {
          fills: [{umid, orderHash: candidate.orderHash}],
          spentGive: fillWant.toString(),
          receivedWant: fillGive.toString(),
          unfilledGive: (budget - fillWant).toString(),
        };
      } catch (e) {
        // The chosen order was consumed (filled, cancelled, or matched by the
        // off-ledger matcher) between our book read and this fill — the gateway
        // book can lag the on-ledger consume marker, and the live matcher may
        // settle a resting maker before us. Skip this candidate and try the next
        // best crossing maker rather than failing the whole market order. Any
        // OTHER error (balance, dust, network, a rejected minReceive) is real —
        // surface it.
        // A terminal-state rejection (the order was filled/cancelled/matched
        // out from under us) classifies to ALREADY_SETTLED - branch on the
        // stable code rather than re-matching the English message text.
        const code =
          e instanceof VarnirError ? e.code : classifyRejectionMessage(e instanceof Error ? e.message : String(e));
        // After a lost reply it can be OUR fill that settled the order, so the
        // next order would be a second payment: the flagged error stops here.
        if (code === 'ALREADY_SETTLED' && !(e instanceof LedgerRejection && e.afterTransportFailure)) {
          sawRaced = true;
          continue;
        }
        throw e;
      }
    }

    if (sawRaced) {
      throw new Error(
        `Crossing liquidity for ${wantNetwork}/${wantToken} <- ${giveLeg.network}/${giveLeg.token} existed, but every fillable order was consumed (filled/cancelled/matched) before this market order could take it — the book raced us. Retry against the refreshed book.`,
      );
    }
    if (sawUnsigned) {
      throw new Error(
        `Crossing liquidity exists for ${wantNetwork}/${wantToken} <- ${giveLeg.network}/${giveLeg.token}, but the gateway's book did not include a maker signature for any of it, so it cannot be filled directly yet (see OrderBookEntry's doc comment).`,
      );
    }
    throw new Error(
      `Crossing orders exist for ${wantNetwork}/${wantToken} <- ${giveLeg.network}/${giveLeg.token}, but none can accept a fill of ${giveLeg.amount} without leaving fractional-unit dust.`,
    );
  }

  /**
   * What a send's transaction produced besides moving money: a treasury
   * proposal (nothing moved) or a new-recipient hold (debited, not yet
   * delivered). The two are exclusive - a proposal returns before the
   * presign/credit step where a hold is decided.
   *
   * The hold is read from `$responses` first (no extra request). Otherwise
   * each stream the transaction created is read ONCE and checked for both,
   * so a send with no hold makes exactly the reads it made before the hold
   * existed - one per created stream, stopping at a proposal.
   */
  private async inspectCreated(
    response: LedgerResponse,
    kind: 'l1' | 'l2',
  ): Promise<{proposal: TransferProposal | null; hold: TransferHold | null}> {
    const fromResponses = holdFromResponses(response.$responses, kind);
    const created = response.$streams?.new;
    if (!created || created.length === 0) return {proposal: null, hold: fromResponses};
    let hold: TransferHold | null = fromResponses;
    // EVERY created stream is read until visible, not just the first: reads
    // go to whichever gateway answers, so a failover between two reads can
    // land on a node that has not written this commit yet even though the
    // previous gateway had.
    for (const {id} of created) {
      const doc = await this.readCreatedStreamDoc(id, response.$umid ?? '');
      const proposal = proposalFromDoc(id, doc);
      if (proposal) return {proposal, hold: null};
      // The hold lives on the new `l1.presign` or `l2.hold` stream as a
      // `hold` block (Varnir.CryptoTransfer's holdBlock).
      if (!hold && doc.hold) hold = parseTransferHold(doc.hold, {id, kind});
    }
    return {proposal: null, hold};
  }

  /**
   * Backoff between reads in readCreatedStreamDoc: six reads over ~7.75 s,
   * well past the 2 s lag budget the Pass B acceptance probe allows. Static
   * and mutable only so tests can shorten it; not public API.
   */
  private static createdStreamRetryDelaysMs: readonly number[] = [250, 500, 1000, 2000, 4000];

  /**
   * A stream the transaction just created, read until it is visible.
   *
   * Read-after-write: the gateway may read a node that has not yet written
   * this commit (Activeledger v5's P2P commit replies before every peer has
   * written; the audit in the Activeledger v5 testnet notes §4.2 #1).
   * A not-found read used to mean "not a proposal", which reported a
   * treasury-held send as an ordinary transfer. Every id in `$streams.new`
   * exists once the commit has landed, so not-found here is lag: retry
   * with backoff, and if it never appears, throw OUTCOME_UNKNOWN carrying the
   * committed umid rather than guess. It is not a resend signal.
   */
  private async readCreatedStreamDoc(id: string, umid: string): Promise<Record<string, unknown>> {
    for (let attempt = 0; ; attempt++) {
      try {
        const doc = await this.readStreamDoc(id);
        if (doc) return doc;
      } catch {
        // A gateway outage is retried the same way as lag.
      }
      const delays = VarnirClient.createdStreamRetryDelaysMs;
      if (attempt >= delays.length) break;
      await delay(delays[attempt]!);
    }
    throw new VarnirError(
      'OUTCOME_UNKNOWN',
      `Transaction ${umid} COMMITTED, but the stream it created (${id}) could not be read back, so whether it was ` +
        `held for co-sign is unknown. Do NOT resend: check getTransferProposal('${id}') once the gateways catch up.`,
      {committedUmid: umid},
    );
  }

  /**
   * Stream documents read straight from the ledger nodes (node-read.ts; one node by default, `nodeReadQuorum` >= 2
   * agreeing in strict mode): per id, the document, or null with `why` (not found, no node answered, or no quorum).
   * Only when `nodeReadGatewayFallback` is set is a stream that got no answer read through the gateways instead
   * (readStreamDoc).
   */
  private async readAgreedStreams(ids: string[]): Promise<Map<string, {doc: Record<string, unknown> | null; why: string}>> {
    const reads = await readStreamsFromNodes(this.config.ledgerNodes, ids, {quorum: this.nodeReadQuorum});
    const out = new Map<string, {doc: Record<string, unknown> | null; why: string}>();
    for (const id of ids) {
      const r = reads.get(id)!;
      if (r.ok) {
        out.set(id, {doc: r.doc, why: r.doc ? '' : this.nodeReadQuorum === 1 ? 'not found on the ledger node read' : `not found on ${this.nodeReadQuorum} agreeing nodes`});
      } else if (this.nodeReadGatewayFallback) {
        const doc = await this.readStreamDoc(id).catch(() => null);
        out.set(id, {doc, why: `${r.reason}; the gateway fallback found nothing either`});
      } else {
        out.set(id, {doc: null, why: r.reason});
      }
    }
    return out;
  }

  /** One stream's document off the gateways, or null for a not-found/error body. */
  private async readStreamDoc(id: string): Promise<Record<string, unknown> | null> {
    assertReadableStreamId(id);
    const doc = await gatewayGet<unknown>(this.config.gateways, `/console/stream/${encodeURIComponent(id)}`);
    if (!doc || typeof doc !== 'object') return null;
    const {notFound, error} = doc as {notFound?: boolean; error?: string};
    return notFound || error ? null : (doc as Record<string, unknown>);
  }

  /**
   * Reads a treasury proposal by its stream id, or null if that stream is
   * not one (the normal send path creates streams of its own).
   */
  async getTransferProposal(id: string): Promise<TransferProposal | null> {
    return proposalFromDoc(id, await this.readStreamDoc(id));
  }

  /**
   * Confirms a treasury proposal, which executes the transfer on the terms
   * the ledger stored - not on anything passed here. Needs a client built
   * with a key holding treasury authority on this identity; an ordinary key
   * is rejected by the contract, which is the entire point of the split.
   *
   * `wallet` is genuinely the confirmer's decision, not a re-statement of
   * the proposer's: the stored request is `$i.owner`, which carries the
   * amount and destination but not which of the identity's wallets pays.
   * Pass one explicitly, or leave it out and the first of this identity's
   * wallets on the proposal's chain is named - the gateway is the one that
   * actually selects the signing wallet at signing time, judged against the
   * proposal's own amount (see `send()`). That applies to an L1 withdrawal
   * only: an on-ledger transfer proposal credits its stored recipient and
   * needs no wallet, so it is confirmed even when this identity owns none,
   * and the result's `wallet` is set only if one was passed. A `payinvoice`
   * proposal needs no wallet either: the confirm names its stored recipient,
   * invoice and invoice wallet, and for a tenancy invoice the creator's shard
   * (read from the ledger nodes now).
   *
   * A proposal is single-use. Confirming one twice is rejected by the
   * contract as "Approved Already" rather than sending twice, so a retry
   * after an ambiguous timeout is safe.
   */
  async confirmTransfer(
    proposalId: string,
    options?: {wallet?: VarnirWallet; chain?: VarnirChainInput},
  ): Promise<VarnirTransfer> {
    const proposal = await this.getTransferProposal(proposalId);
    if (!proposal) {
      throw new VarnirError('NOT_FOUND', `${proposalId} is not a treasury proposal on this network.`);
    }
    if (proposal.approvedBy) {
      throw new Error(
        `Proposal ${proposalId} was already confirmed by ${proposal.approvedBy}. Proposals are single-use.`,
      );
    }

    // The same courtesy the stake guard below already provides: catch a
    // dead proposal here with a clear typed error, rather than let it reach
    // the contract's own "Proposal Expired" rejection. The contract remains
    // the real enforcement (Varnir.CryptoTransfer's confirm branch, gated on
    // this same `expiresAt`) - this only saves the round trip. Uses
    // `isProposalExpired`, which fails closed the same way the contract
    // does: no `expiresAt` at all reads as expired, not as unbounded.
    if (proposal.isExpired) {
      throw new VarnirError(
        'EXPIRED',
        proposal.expiresAt
          ? `Proposal ${proposalId} expired at ${proposal.expiresAt} and can no longer be confirmed. Void it instead if it is no longer wanted.`
          : `Proposal ${proposalId} carries no expiresAt at all, which reads as already expired (fail-closed, same as the contract). It can no longer be confirmed - void it instead if it is no longer wanted.`,
      );
    }

    // An on-ledger transfer raised before the ledger stored its recipient has
    // nobody to credit; the contract refuses it in the vote with this same
    // message. Saves the round trip.
    if (proposal.entry === 'transfer' && !proposal.recipient) {
      throw new VarnirError(
        'VALIDATION',
        `Proposal ${proposalId}: proposal predates recipient storage; void and resubmit.`,
      );
    }
    // A payinvoice proposal is confirmed by naming its own recipient, invoice and wallet again; the ledger refuses it
    // with this same message when it recorded none of them.
    if (proposal.entry === 'payinvoice' && (!proposal.recipient || !proposal.invoice)) {
      throw new VarnirError(
        'VALIDATION',
        `Proposal ${proposalId}: PayInvoice - the proposal does not record its invoice; void it and pay again.`,
      );
    }

    // Fails fast (and with the existing clear message) if this client has no
    // ledger key at all, before the checks below trust `this.publicKeyHex` -
    // it's set together with `privateKeyHex` in the constructor, so passing
    // this guarantees it is non-null.
    this.requireLedgerKey('confirmTransfer');

    // Guards the SDK's own "silent success" bug: without this, a key that
    // cannot confirm still gets a umid back - the contract's cosign-confirm
    // branch (`hasAuthorityStake(80, owner)`) falls through to the ordinary
    // agent-policy path and quietly re-files the request as a brand-new
    // proposal instead of executing OR rejecting the confirm. Catch both
    // ways a confirm can be illegitimate before submitting anything.
    //
    // MUST use the on-wire, UNTAGGED public key here, not `this.publicKeyHex`
    // directly: for a post-quantum key `publicKeyHex` carries the SDK's own
    // `<type>:<base64>` tag (see pq-keys.ts), but `listLedgerKeys()` and the
    // contract's own `signingKeyHash` both work off the untagged value the
    // ledger actually stores. Comparing the tagged form against either one
    // silently never matches - `this.publicKeyHex` reads like the obvious
    // field to reach for here, but it is the wrong one.
    const ownWireKey = onWirePublicKey(this.publicKeyHex as string).publicKey;
    const ownKey = (await this.listLedgerKeys()).find((k) => samePublicKey(k.publicKey, ownWireKey));
    // Keyed off role, not a bare stake comparison - see
    // `hasTreasuryAuthority`'s own doc comment for why a stake-only check
    // (this used to be `!ownKey || ownKey.stake < 80`) wrongly admits a
    // legacy read-only key (stake 9000).
    if (!VarnirClient.hasTreasuryAuthority(ownKey)) {
      let reason: string;
      if (!ownKey) {
        reason = 'is not attached to this identity at all';
      } else if (ownKey.role === 'readonly' || ownKey.role === 'offledger') {
        reason = `has role '${ownKey.role}', which can never confirm a treasury proposal regardless of stake`;
      } else {
        reason = `only has stake ${ownKey.stake}`;
      }
      throw new VarnirError(
        'NOT_OWNER',
        `This key cannot confirm proposal ${proposalId}: confirming a treasury proposal needs stake >= 80 (a treasury/dual key) and not a read-only/off-ledger role, and this key ${reason}. Confirm with a key that holds treasury authority instead.`,
      );
    }
    // Separation of duties: the same key that raised this proposal cannot
    // also confirm it, matching the contract's own "Cannot verify your own
    // proposal" rejection (Varnir.CryptoTransfer.ts) - echoed verbatim below.
    // Hashed from the same untagged `ownWireKey`, for the same reason as above.
    if (proposal.proposedBy && proposal.proposedBy === VarnirClient.keyHashHex({public: ownWireKey})) {
      throw new VarnirError(
        'TREASURY_GATED',
        `Cannot verify your own proposal: ${proposalId} was raised by this same key. Confirm it with a different treasury key that didn't propose it.`,
      );
    }

    // An on-ledger transfer (`entry: 'transfer'`, recipient checked above)
    // pays no L1 wallet at all - it credits `proposal.recipient` on the
    // ledger - so it needs no wallet on any chain, and an identity that owns
    // none (a ledger-only treasury) can still confirm it. The returned
    // `wallet` is then only what the caller passed, else undefined.
    // A payinvoice proposal (M-B) is paid on the ledger too: no L1 wallet. The confirm names the invoice and its wallet
    // as stored, and for a tenancy invoice the creator's shard as `$o.invoiceTenant` (worked out now from the agreed
    // node read: the ledger re-runs every invoice check at the confirm).
    let wallet = options?.wallet;
    let invoiceOutputs: Record<string, {$stream: string}> = {};
    if (proposal.entry === 'payinvoice') {
      const invoice = proposal.invoice!;
      const invoiceTenant = await this.ledgerInvoices.confirmInvoiceTenant(invoice.id);
      invoiceOutputs = {
        invoice: {$stream: invoice.id},
        wallet: {$stream: invoice.wallet},
        ...(invoiceTenant ? {invoiceTenant: {$stream: invoiceTenant}} : {}),
      };
    } else if (proposal.entry !== 'transfer') {
      const chain =
        options?.wallet?.chain ??
        options?.chain ??
        (proposal.request.network ? chainFromLedgerCode(String(proposal.request.network)) : null);
      if (!chain) {
        throw new Error(
          `Cannot tell which chain proposal ${proposalId} is for (stored network: ${String(
            proposal.request.network,
          )}). Pass a chain or a wallet explicitly.`,
        );
      }
      if (!wallet) {
        const candidates = (await this.listWallets()).filter((w) => w.chain === chain);
        if (candidates.length === 0) throw new Error(`This identity owns no wallet on ${chain}.`);
        wallet = candidates[0] as VarnirWallet;
      }
    }

    const escrowShard = proposalEscrowShard(proposal);
    const tx = {
      $sigs: {} as Record<string, string>,
      $tx: {
        $contract: contractRef(this.config.contracts.cryptoTransfer),
        $namespace: this.config.namespace,
        // Overwritten by the contract from the proposal's own stored entry -
        // sent only because a transaction needs one.
        $entry: 'sign',
        $i: {
          owner: {
            $stream: this.identity,
            // Every one of these is replaced by the stored request before the
            // contract acts on it. Sent so the shape matches what it expects,
            // not because these values are honoured.
            network: proposal.request.network,
            token: proposal.request.token,
            amount: proposal.request.amount,
            to: proposal.request.to,
          },
        },
        // {$stream: id}, not a bare id. ActiveLedger resolves the streams a
        // transaction names, and an unresolvable output comes back as
        // "Stream(s) not found" - which reads like the proposal does not
        // exist rather than like a malformed reference. Same shape
        // createWallet uses for $o.wallet.
        //
        // An on-ledger transfer also names its recipient stream: the contract
        // credits it, and only a stream the transaction names is loaded for
        // writing. The contract checks this is the proposal's own stored
        // recipient and refuses anything else; wallet and address are taken
        // from the proposal, so they are not sent.
        //
        // A proposal holding its tenancy fee in escrow (R2, tag-free fees on)
        // also names that shard, which the confirm pays it to; the ledger
        // refuses a confirm that does not ("name its tenancy shard").
        $o: {
          approved: {$stream: proposalId},
          ...(proposal.recipient ? {to: {$stream: proposal.recipient.stream}} : {}),
          ...(escrowShard ? {tenant: {$stream: escrowShard}} : {}),
          ...invoiceOutputs,
        },
        // No $r.wallet - the gateway selects the signing wallet at signing
        // time, judged against the proposal's own amount (see send() and
        // minigate's selectSigningWallet). The client no longer chooses it.
        $r: {},
      },
    };
    // Time-bound and make the tx unique BEFORE signing - see stampExpiry.
    stampExpiry(tx.$tx as {$expire?: number});
    tx.$sigs[this.identity] = signPayload(tx.$tx, this.requireLedgerKey('confirmTransfer'));

    const response = await sendToAnyNode(this.config.ledgerNodes, tx);
    if (!response.$umid) {
      throw new Error('The ledger accepted the confirmation but returned no transaction id to track it by.');
    }
    return {
      umid: response.$umid,
      // The wallet the caller referenced; the one that actually signs is chosen
      // by the gateway and is readable from getTransfer(umid) once settled.
      // Undefined for an on-ledger proposal confirmed without one.
      ...(wallet ? {wallet} : {}),
    };
  }

  /**
   * Retires a held proposal without executing it - Varnir.CryptoTransfer's
   * `voteVoid`/`commitVoid` (`$entry: "void"`, named on `$o.proposal`, NOT
   * `$o.approved` - that slot is what the confirm machinery reads, and a void
   * deliberately stays out of it so no path can read one operation as the
   * other). Moves no money, and cannot: the contract's void branch returns
   * before it ever reaches the treasury/amount logic.
   *
   * Mirrors `confirmTransfer`'s shape: fetch the proposal, refuse an already-
   * terminal one, check the caller's authority BEFORE submitting, then build
   * and send.
   *
   * Who may void, per the contract (`voteVoid`): the key that RAISED the
   * proposal (`proposedBy`), or any key that could have CONFIRMED it - stake
   * >= 80, excluding a read-only or off-ledger key. Those two are refused
   * earlier in `vote()`, unconditionally, for every entry including this one
   * - and unconditionally regardless of stake, which matters because a
   * legacy read-only key still carries stake 9000 (>= 80). That is why this
   * checks `role` (readonly/offledger), not a bare stake comparison -
   * `deriveKeyRole` is what actually captures those two exclusions.
   */
  async voidTransfer(proposalId: string): Promise<{proposal: string; umid: string}> {
    const proposal = await this.getTransferProposal(proposalId);
    if (!proposal) {
      throw new VarnirError('NOT_FOUND', `${proposalId} is not a treasury proposal on this network.`);
    }
    if (proposal.approvedBy) {
      throw new VarnirError(
        'ALREADY_SETTLED',
        `Proposal ${proposalId} was already confirmed by ${proposal.approvedBy}. A confirmed proposal cannot be voided.`,
      );
    }
    if (proposal.voidedBy) {
      throw new VarnirError(
        'ALREADY_SETTLED',
        `Proposal ${proposalId} was already voided by ${proposal.voidedBy}. Voiding is single-use, the same as confirming.`,
      );
    }

    // Fails fast if this client has no ledger key at all, before the checks
    // below trust `this.publicKeyHex` - same reasoning as confirmTransfer's
    // own call.
    this.requireLedgerKey('voidTransfer');

    // MUST use the on-wire, UNTAGGED public key here, not `this.publicKeyHex`
    // directly - identical reasoning to confirmTransfer's own note: for a
    // post-quantum key `publicKeyHex` carries the SDK's own `<type>:<base64>`
    // tag, but `listLedgerKeys()` and the contract's own `signingKeyHash`/
    // `proposedBy` both work off the untagged value the ledger actually
    // stores.
    const ownWireKey = onWirePublicKey(this.publicKeyHex as string).publicKey;
    const ownKeyHash = VarnirClient.keyHashHex({public: ownWireKey});

    const isProposer = !!proposal.proposedBy && proposal.proposedBy === ownKeyHash;
    const ownKey = (await this.listLedgerKeys()).find((k) => samePublicKey(k.publicKey, ownWireKey));
    const couldHaveConfirmed = VarnirClient.hasTreasuryAuthority(ownKey);

    if (!isProposer && !couldHaveConfirmed) {
      throw new VarnirError(
        'NOT_OWNER',
        `This key cannot void proposal ${proposalId}: voiding needs either the key that raised it or a key with treasury authority (stake >= 80, excluding read-only/off-ledger), and this key ${
          ownKey ? `has role '${ownKey.role}' at stake ${ownKey.stake}` : 'is not attached to this identity at all'
        }.`,
      );
    }

    const tx = {
      $sigs: {} as Record<string, string>,
      $tx: {
        $contract: contractRef(this.config.contracts.cryptoTransfer),
        $namespace: this.config.namespace,
        $entry: 'void',
        // No amount/network/token/to - a void carries none, and the contract
        // never reads them for this entry.
        $i: {owner: {$stream: this.identity}},
        // {$stream: id}, not a bare id - same reasoning as confirmTransfer's
        // own $o.approved. Named on $o.proposal, NOT $o.approved - see this
        // method's own doc comment for why that split matters.
        $o: {proposal: {$stream: proposalId}},
        $r: {},
      },
    };
    // Time-bound and make the tx unique BEFORE signing - see stampExpiry.
    stampExpiry(tx.$tx as {$expire?: number});
    tx.$sigs[this.identity] = signPayload(tx.$tx, this.requireLedgerKey('voidTransfer'));

    const response = await sendToAnyNode(this.config.ledgerNodes, tx);
    if (!response.$umid) {
      throw new Error('The ledger accepted the void but returned no transaction id to track it by.');
    }
    return {
      proposal: proposalId,
      umid: response.$umid,
    };
  }

  /**
   * Proposals on this identity waiting for a treasury key, newest read each
   * time.
   *
   * Read off the identity's own stream, where the contract registers each
   * one as it is created. That matters because proposal streams are only
   * readable by id and nothing indexes them: without this an approver would
   * have to be told the id out of band, which is precisely what an automated
   * approver cannot arrange.
   *
   * Entries are verified against the proposal stream itself before being
   * returned, so one left behind by a confirmation that could not tidy up
   * after itself is not reported as still pending.
   */
  /**
   * The contract id for Varnir.Keys, or a clear error naming what to set.
   * See `VarnirContractIds.keys` for why it can legitimately be unset.
   */
  private requireKeysContract(action: string): string {
    const id = this.config.contracts.keys;
    if (!id) {
      throw new Error(
        `${action} needs the Varnir.Keys contract id, which this network's config does not carry. ` +
          `Pass it as endpoints.contracts.keys when constructing the client.`,
      );
    }
    return id;
  }

  /** Signs and submits a Varnir.Keys transaction against this identity. */
  private async submitKeyChange(action: string, input: Record<string, unknown>): Promise<string> {
    const tx = {
      $sigs: {} as Record<string, string>,
      $tx: {
        $contract: contractRef(this.requireKeysContract(action)),
        $namespace: this.config.namespace,
        // The identity is the input: Varnir.Keys' vote() reads $i.owner and
        // requires a stake-100 signature on it, so the owner authorises its
        // own key changes and no other role can.
        $i: {owner: {$stream: this.identity, ...input}},
      },
    };
    // Keyed by the stream id being signed for, not by the $i object key -
    // keying it 'owner' fails with "Input Signature Incorrect".
    // Time-bound and make the tx unique BEFORE signing - see stampExpiry.
    stampExpiry(tx.$tx as {$expire?: number});
    tx.$sigs[this.identity] = signPayload(tx.$tx, this.requireLedgerKey(action));

    const response = await sendToAnyNode(this.config.ledgerNodes, tx);
    if (!response.$umid) {
      throw new Error('The ledger accepted the key change but returned no transaction id to track it by.');
    }
    return response.$umid;
  }

  /**
   * Registers another key against this identity and gives it a role - the
   * setup step the whole propose/confirm flow rests on, and the reason a
   * process can be given spending powers without being given the identity.
   *
   * Must be called with the identity's own stake-100 key: Varnir.Keys rejects a
   * key change signed by anything else, so no key can widen its own
   * authority or mint a peer.
   *
   * Adding a `verifier` or `dual` key is the act that arms approval for the
   * whole identity - it sets both the confirming key and the threshold at
   * once, because an identity with a threshold and nobody able to confirm
   * would be one that cannot spend at all.
   *
   * Read the result back with `listLedgerKeys()`, which returns every
   * authority on this identity along with its type/role/scopes/policy.
   *
   * Pass `expire` to issue the key with a lifetime (Activeledger 4.8.0+).
   * Omitting it means the key never expires - see `AddKeyOptions.expire` for
   * the two keys that may never be given one.
   */
  async addKey(options: AddKeyOptions): Promise<string> {
    // The authority the ledger stores carries the untagged public key and its
    // type separately, exactly like the onboard `$i` input - so a post-quantum
    // key added as an authority is verified with the right primitive later. A
    // plain '0x'-hex key resolves to secp256k1, unchanged.
    const {type, publicKey} = onWirePublicKey(options.publicKeyHex);
    if (options.type && options.type !== type) {
      throw new VarnirError(
        'VALIDATION',
        `addKey: options.type '${options.type}' does not match the key's actual type '${type}'.`,
      );
    }
    const add: {public: string; type: string; expire?: string} = {public: publicKey, type};
    // A lifetime for the key (Activeledger 4.8.0+). Refused client-side first
    // so the common mistakes come back as VALIDATION rather than as a ledger
    // rejection; Varnir.Keys re-checks every one of them and stays the
    // authority. Absent means the key never expires, so nothing is written
    // unless a lifetime was actually asked for.
    if (options.expire !== undefined) {
      await this.checkKeyExpire(options.expire, publicKey);
      add.expire = options.expire;
    }
    // Adding a key that is already attached REPLACES it (Activeledger keeps one
    // authority per key, last write winning), and Varnir.Keys refuses the owner
    // key only when an expiry is set. So this would take the owner's stake away
    // and leave an identity nobody can re-key. Only the owner key can sign a key
    // change, so the key signing this one is the owner's.
    if (
      VarnirClient.computeIdentity(publicKey) === this.identity ||
      (this.publicKeyHex && samePublicKey(onWirePublicKey(this.publicKeyHex).publicKey, publicKey))
    ) {
      throw new VarnirError(
        'VALIDATION',
        "addKey: that is this identity's own stake-100 owner key. Adding it would replace it with a lesser key, and nothing could re-key the identity again.",
      );
    }
    // `periodCap` without `windowMs` is a cap with no window to be a cap OVER.
    // The contract stores restrictions verbatim, so such a rule is written
    // on-ledger and then never rate-limits anything - a spend policy that
    // reads as enforcing and is not. Refuse it here rather than sign it.
    for (const [asset, rule] of Object.entries(options.policy?.rules ?? {})) {
      if (rule.periodCap !== undefined && rule.windowMs === undefined) {
        throw new VarnirError(
          'VALIDATION',
          `addKey: policy rule '${asset}' sets periodCap without windowMs. A rolling-window cap needs its window length, ` +
            'or the rule is stored on-ledger and never limits anything.',
        );
      }
    }
    // The restrictions object the contract writes verbatim (overwrites the
    // offledger default). Present only when there is something to carry.
    const restrictions: KeyRestrictions | undefined =
      options.scopes || options.policy
        ? {
            version: 1,
            ...(options.scopes ? {scopes: options.scopes} : {}),
            ...(options.policy ? {policy: options.policy} : {}),
          }
        : undefined;
    switch (options.role) {
      case 'offledger':
        if (options.approvalThreshold !== undefined) {
          throw new VarnirError(
            'VALIDATION',
            'approvalThreshold applies to a confirming key (verifier or dual), not an offledger key.',
          );
        }
        return this.submitKeyChange('addKey', {
          add,
          offledger: true,
          scopes: options.scopes ?? [],
          ...(restrictions ? {restrictions} : {}),
        });
      case 'dual':
      case 'verifier':
        return this.submitKeyChange('addKey', {
          // Always a string: Varnir.Keys gates on the value's truthiness, so a
          // numeric 0 is silently ignored and leaves the identity ungated -
          // the exact opposite of what asking for a zero threshold means.
          treasury: normaliseThreshold(options.approvalThreshold ?? '0'),
          // Same stake either way - both have to clear the same gate to
          // confirm. The label is what separates confirming from
          // confirming-and-raising, and the contract reads it back.
          ...(options.role === 'verifier' ? {verifyOnly: true} : {}),
          add,
          ...(restrictions ? {restrictions} : {}),
        });
      case 'readonly':
        return this.submitKeyChange('addKey', {read: true, add, ...(restrictions ? {restrictions} : {})});
      case 'proposer':
        if (options.approvalThreshold !== undefined) {
          throw new VarnirError(
            'VALIDATION',
            'approvalThreshold applies to a key that can confirm (verifier or dual), not a proposer. ' +
              'The threshold is a property of the identity, set when a confirming key is added.',
          );
        }
        return this.submitKeyChange('addKey', {add, ...(restrictions ? {restrictions} : {})});
      default: {
        const unreachable: never = options.role;
        throw new Error(`Unknown key role '${String(unreachable)}'.`);
      }
    }
  }

  /**
   * Client-side fail-fast for `AddKeyOptions.expire`, mirroring Varnir.Keys'
   * own `checkKeyExpire`. A CONVENIENCE, NOT THE ENFORCEMENT: the contract
   * re-checks all four refusals against its consensus clock and its own read
   * of the authorities, and that is what actually protects the identity. This
   * exists so the ordinary mistakes come back as a `VALIDATION` error naming
   * the problem, instead of as a ledger rejection.
   *
   * Only ever called when a lifetime was asked for - absent means never
   * expires, which needs no checking.
   */
  private async checkKeyExpire(expire: string, publicKey: string): Promise<void> {
    if (typeof expire !== 'string' || !AUTHORITY_EXPIRE_ISO.test(expire)) {
      throw new VarnirError(
        'VALIDATION',
        `addKey: expire must be an absolute ISO 8601 instant with an explicit zone, e.g. '2030-01-01T00:00:00Z' - got ${JSON.stringify(expire)}. ` +
          'It is a deadline, not a TTL, and a zone-less value would be read as each node\'s own local time.',
      );
    }
    const expireAt = new Date(expire).getTime();
    if (Number.isNaN(expireAt)) {
      throw new VarnirError('VALIDATION', `addKey: expire '${expire}' is ISO-shaped but not a real date.`);
    }
    // Wall clock here, consensus clock in the contract. A key dated within
    // the gap between the two is refused by whichever notices first, which is
    // the right outcome either way - it could never sign anything.
    if (expireAt <= Date.now()) {
      throw new VarnirError(
        'VALIDATION',
        `addKey: expire '${expire}' is already in the past. A key that expires on arrival can never sign anything.`,
      );
    }

    // The owner key. Recomputing the identity from the key is the precise
    // test for the stake-100 authority (an identity IS sha256(publicKey +
    // streamName) of its onboarding key) and needs no network read - the same
    // check `removeKey` makes, for the same reason: the owner is the recovery
    // path, and a lapsed owner is an identity nobody can ever re-key.
    if (VarnirClient.computeIdentity(publicKey) === this.identity) {
      throw new VarnirError(
        'VALIDATION',
        "addKey: that is this identity's own stake-100 owner key, which cannot be given an expiry. " +
          'Re-keying is owner-signed, so once the owner key lapsed nothing could ever re-key the identity.',
      );
    }

    // The lockout invariant: at least one authority must keep NO `expire`
    // field at all. Costs one gateway read, and only on the path that asked
    // for a lifetime.
    let keys: VarnirLedgerKey[];
    try {
      keys = await this.listLedgerKeys();
    } catch {
      // A gateway that could not answer is not evidence of a lockout. The
      // contract makes this same check against its own authoritative read, so
      // deferring to it is safe; refusing here on a failed read would break
      // legitimate calls whenever a node is having a bad day.
      return;
    }
    // Likewise: an empty list is a read that told us nothing (every onboarded
    // identity has at least its owner authority), not an identity with no
    // keys. The engine's own hasNonExpiringAuthority fails open on empty too.
    if (!keys.length) return;
    // An add whose key is already attached REPLACES that authority -
    // Activeledger dedupes by key hash - so the surviving authorities are the
    // only place a permanent key can come from. PERMANENT means `expire` is
    // absent entirely; a far-future expiry does not count.
    const surviving = keys.filter((k) => !samePublicKey(k.publicKey, publicKey));
    if (!surviving.some((k) => k.expire === null)) {
      throw new VarnirError(
        'VALIDATION',
        `addKey: this is the only key on '${this.identity}' with no expiry, so giving it one would leave every ` +
          'authority expiring and lock the identity out on a timer. At least one key must have no expiry at all - ' +
          'a far-future date does not count.',
      );
    }
  }

  /**
   * Removes an added key (and its restrictions) from this identity. The
   * owner-signed counterpart to `addKey` - Varnir.Keys' remove-branch reads
   * `$i.owner.remove` and deletes both the authority and its restrictions slot.
   * Must be called with the identity's own stake-100 key (submitKeyChange signs
   * with it); the contract refuses removing the stake-100 owner itself.
   */
  async removeKey(publicKeyHex: string): Promise<string> {
    const {publicKey} = onWirePublicKey(publicKeyHex);
    // The owner's own key cannot be removed, and the contract says so by doing
    // nothing rather than by rejecting: Varnir.Keys' remove branch only matches
    // authorities with `stake !== 100`, so passing the owner key deletes no
    // authority and the transaction still RESOLVES. Without this guard
    // removeKey hands back a real $umid for a transaction that changed no
    // state, and the caller believes the owner key is gone.
    //
    // The stake-100 authority IS the onboarding key, and an identity is
    // sha256(publicKey + streamName) of exactly that key - so recomputing the
    // identity from the argument is the precise test, and works whether the
    // caller passes a type-tagged key or the untagged `publicKey` read back
    // from `listLedgerKeys()`. VALIDATION, matching addKey's own client-side
    // misuse guards above.
    if (VarnirClient.computeIdentity(publicKey) === this.identity) {
      throw new VarnirError(
        'VALIDATION',
        "removeKey: that is this identity's own stake-100 owner key, which Varnir.Keys will not remove - " +
          'the transaction would resolve without changing anything. An identity cannot remove the key that owns it.',
      );
    }
    return this.submitKeyChange('removeKey', {remove: publicKey});
  }

  /**
   * Changes when approval is required, leaving the treasury key itself
   * alone. Same values as `AddKeyOptions.approvalThreshold`.
   *
   * `'-1'` is the way to suspend approval without removing the key - the
   * key keeps its authority, so it can be armed again with one call rather
   * than re-provisioned.
   */
  async setApprovalThreshold(threshold: string | Record<string, string>): Promise<string> {
    return this.submitKeyChange('setApprovalThreshold', {treasury: normaliseThreshold(threshold)});
  }

  /**
   * Leaves a tenancy: Varnir.Tenants `leave` clears this identity's membership
   * record (`tm`), whichever tenant wrote it, signed with exactly one of this
   * identity's own live stake-100 owner keys and nothing from the tenant, so a
   * user never needs the tenant's help to leave. Only this identity's own
   * stream is an input.
   *
   * `tenantId` (optional, 64 lowercase hex) names the tenant as `$r.tenant`
   * (read-only): the ledger then refuses unless the record is that tenant's.
   * The `tenant-member-left` event names the tenant from the record's `m` or
   * from `tenantId`.
   *
   * Resolves `{umid, alreadyLeft: false}` when the record was cleared. When
   * the ledger answers that this identity holds no membership record, it
   * resolves `{umid: null, alreadyLeft: true}`: that is the outcome of a
   * resend after a lost reply (the first leave committed), and also of an
   * identity that never joined; either way it is not a member now. Any other
   * refusal throws the usual LedgerRejection (a VarnirError: a recovered
   * identity is IDENTITY_RECOVERED, a record of another tenant than
   * `tenantId` is CONTRACT_REJECTED). Bad input and a missing contract id
   * throw VALIDATION before anything is signed.
   *
   * Leaving ends the membership record only. It does not clear markets
   * eligibility (`el`; that is a separate entry), and the tenant's gateway may
   * let the identity join again.
   */
  async leaveTenant(options: {tenantId?: string} = {}): Promise<{umid: string | null; alreadyLeft: boolean}> {
    if (typeof options !== 'object' || options === null || Object.keys(options).some((k) => k !== 'tenantId')) {
      throw new VarnirError('VALIDATION', 'leaveTenant: options must be {tenantId?}.');
    }
    const {tenantId} = options;
    if (tenantId !== undefined && (typeof tenantId !== 'string' || !/^[0-9a-f]{64}$/.test(tenantId))) {
      throw new VarnirError('VALIDATION', 'leaveTenant: tenantId must be the 64-character lowercase hex id of the tenant master stream.');
    }
    if (tenantId === this.identity) {
      throw new VarnirError('VALIDATION', 'leaveTenant: tenantId names this identity, not a tenant master.');
    }
    const contract = this.config.contracts.tenants;
    if (!contract) {
      throw new VarnirError(
        'VALIDATION',
        "leaveTenant needs the Varnir.Tenants contract id, which this network's config does not carry. " +
          'Pass it as endpoints.contracts.tenants when constructing the client.',
      );
    }
    const tx = {
      $sigs: {} as Record<string, string>,
      $tx: {
        $contract: contractRef(contract),
        $namespace: this.config.namespace,
        $entry: 'leave',
        // The only input: the contract refuses any other $i or $o, so leaving
        // locks this identity's stream and nothing shared.
        $i: {owner: {$stream: this.identity}},
        // Read-only (never locked); only when the caller names the tenant.
        $r: tenantId ? {tenant: tenantId} : {},
      },
    };
    // Time-bound and make the tx unique BEFORE signing - see stampExpiry.
    stampExpiry(tx.$tx as {$expire?: number});
    tx.$sigs[this.identity] = signPayload(tx.$tx, this.requireLedgerKey('leaveTenant'));

    let response;
    try {
      response = await sendToAnyNode(this.config.ledgerNodes, tx);
    } catch (e) {
      // Varnir.Tenants runLeave's exact words for "no record at all".
      if (e instanceof LedgerRejection && /holds no membership record: there is nothing to leave/.test(e.message)) {
        return {umid: null, alreadyLeft: true};
      }
      // Leaving again after a leave that did land answers alreadyLeft.
      markRepeatSafe(e);
      throw e;
    }
    if (!response.$umid) {
      throw new VarnirError('OUTCOME_UNKNOWN', 'The ledger accepted the leave but returned no transaction id to track it by.');
    }
    return {umid: response.$umid, alreadyLeft: false};
  }

  async listPendingApprovals(): Promise<PendingApproval[]> {
    const stream = (await this.getIdentityStream()) as StreamDoc & {
      pendingTreasury?: Record<
        string,
        {umid?: string; network?: string; token?: string; amount?: string; to?: string; at?: string}
      >;
    };
    const entries = Object.entries(stream.pendingTreasury ?? {});
    if (entries.length === 0) return [];

    const checked = await Promise.all(
      entries.map(async ([id, summary]) => {
        // The identity is a summary; the proposal stream is the truth. A
        // confirmation (or void) that landed but could not clear the
        // summary would otherwise show up here forever as work to do.
        const proposal = await this.getTransferProposal(id).catch(() => null);
        if (!proposal || proposal.approvedBy || proposal.voidedBy) return null;
        return {
          id,
          umid: summary.umid ?? '',
          network: summary.network ?? null,
          token: summary.token ?? null,
          amount: summary.amount ?? null,
          to: summary.to ?? null,
          at: summary.at ?? null,
          // Off the proposal stream, the authority on the terms - not the
          // identity's own summary - so this is not a second read.
          expiresAt: proposal.expiresAt,
          isExpired: proposal.isExpired,
        } satisfies PendingApproval;
      }),
    );
    return checked.filter((entry): entry is PendingApproval => entry !== null);
  }

  /**
   * Calls `onPending` whenever a proposal appears that this call has not
   * already reported. Returns a function that stops it.
   *
   * Polling, not a live subscription - deliberately, and the shape is the
   * point. An approver is usually an automated process that can neither host
   * a callback URL nor be relied on to hold a connection open, and the
   * identity stream is consensus state rather than a cache, so asking it is
   * the one approach that always works. When a real transport arrives (the
   * contract already emits `treasury-pending` for a gateway to forward),
   * this can be backed by it without callers changing a line.
   *
   * One ordering trap for whoever does that. "Pull everything, then
   * subscribe" loses whatever happens between the pull finishing and the
   * subscription being live - a small window, and the worst kind of failure
   * here, because nothing errors and the approver simply never sees that
   * proposal. Subscribe FIRST, buffer, then pull, then de-duplicate on
   * proposal id, which is safe because listPendingApprovals is idempotent.
   * Done that way the gateway needs no per-subscriber state at all: the
   * ledger is already the durable record, so a lost push has to degrade to
   * this poll rather than to silence.
   *
   * Errors are handed to `onError` rather than thrown or left to become
   * unhandled rejections: a watcher that dies silently on one bad poll is
   * worse than one that reports and keeps going. Without an `onError` they
   * are swallowed and polling continues.
   */
  watchPendingApprovals(
    onPending: (approval: PendingApproval) => void,
    options?: {intervalMs?: number; onError?: (error: unknown) => void},
  ): () => void {
    const intervalMs = options?.intervalMs ?? 15_000;
    const seen = new Set<string>();
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const tick = async () => {
      try {
        for (const approval of await this.listPendingApprovals()) {
          if (stopped) return;
          if (seen.has(approval.id)) continue;
          seen.add(approval.id);
          onPending(approval);
        }
      } catch (error) {
        options?.onError?.(error);
      } finally {
        // Scheduled only after the poll finishes, so a slow or hanging read
        // cannot stack overlapping polls on top of each other.
        if (!stopped) timer = setTimeout(tick, intervalMs);
      }
    };
    void tick();

    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
    };
  }

  /**
   * What needs this identity's owner now, derived from state already on the ledger (notifications.ts; plan
   * the notification-area design phase 1): an open recovery against it, a staged guardian change (and
   * one that recently took effect), treasury proposals waiting for approval, payments held by new-recipient
   * protection (the scanner's holds route), and a paid plan near its renewal or just lapsed. Nothing is stored for it.
   *
   * Reads: the identity stream (gateway), each pending proposal, the recovery block and its active record (agreeing
   * ledger nodes, as getRecoveryConfig), and GET /api/users/:id/holds (unsigned, public). Needs no signing key, so a
   * read-only client works. A source that cannot be read is named in `incomplete`, never reported as "nothing needs
   * you". `cursor` is always null: the derived list is bounded.
   */
  async listNotifications(options: ListNotificationsOptions = {}): Promise<NotificationList> {
    return collectNotifications(
      {
        identity: this.identity,
        identityStream: () => this.getIdentityStream(),
        transferProposal: (id) => this.getTransferProposal(id),
        recoveryConfig: () => this.getRecoveryConfig(),
        recoveryRecord: (id) => this.getRecovery(id),
        holds: () => this.listHeldPayments(),
        ...(options.alertSettings ? {alertSettings: options.alertSettings} : {}),
        ...(options.notices ? {notices: options.notices} : {}),
      },
      options,
    );
  }

  /** The scanner's copy of this identity's payments still held (GET /api/users/:id/holds, unsigned). Throws on a failed read. */
  private async listHeldPayments(): Promise<HeldPayment[]> {
    const response = await fetch(`${this.config.apiBaseUrl}/api/users/${encodeURIComponent(this.identity)}/holds`, {
      headers: {accept: 'application/json'},
    });
    const body = (await response.json().catch(() => null)) as {holds?: unknown} | null;
    if (!response.ok || !body || !Array.isArray(body.holds)) {
      throw new VarnirError('NODE_UNREACHABLE', `Reading held payments failed (HTTP ${response.status}).`);
    }
    return body.holds as HeldPayment[];
  }

  /**
   * Polls `listNotifications` and calls `onItem` once for each item id it has not reported before. Returns a function
   * that stops it. The same rules as watchPendingApprovals: polling (a lost push must degrade to the next poll, never
   * to silence), the next poll is scheduled only after the last finished, and errors go to `onError` rather than
   * stopping the watch. `onIncomplete` is called on every poll that could not read a source, with the sources' names,
   * so a caller can say "couldn't check" instead of nothing.
   */
  watchNotifications(
    onItem: (item: NotificationItem) => void,
    options?: ListNotificationsOptions & {
      intervalMs?: number;
      onError?: (error: unknown) => void;
      onIncomplete?: (sources: NotificationSource[]) => void;
    },
  ): () => void {
    const intervalMs = options?.intervalMs ?? 60_000;
    const seen = new Set<string>();
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const tick = async () => {
      try {
        const list = await this.listNotifications({
          kinds: options?.kinds,
          includeInfo: options?.includeInfo,
          alertSettings: options?.alertSettings,
          notices: options?.notices,
        });
        if (stopped) return;
        if (list.incomplete.length) options?.onIncomplete?.(list.incomplete);
        for (const item of list.items) {
          if (stopped) return;
          if (seen.has(item.id)) continue;
          seen.add(item.id);
          onItem(item);
        }
      } catch (error) {
        options?.onError?.(error);
      } finally {
        if (!stopped) timer = setTimeout(tick, intervalMs);
      }
    };
    void tick();

    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
    };
  }

  /**
   * Real on-chain native balances for every wallet this identity owns on
   * one chain, newest read each time (never cached - the whole point is to
   * be current at the moment of sending).
   *
   * Distinct from `getBalances`, and the distinction matters: that reads
   * the identity's pooled L2 book-keeping, summed across all its wallets.
   * This reads what each wallet's own L1 address actually holds. The pool
   * can say 100 while no single wallet holds more than 20.
   *
   * A wallet no provider could answer for comes back with `raw: null`
   * rather than '0', so "we don't know" is never mistaken for "empty".
   */
  async getWalletL1Balances(chain: VarnirChainInput): Promise<VarnirWalletL1Balance[]> {
    const {nativeDecimals} = chainConfig(chain);
    const wallets = (await this.listWallets()).filter((w) => w.chain === chain);
    if (wallets.length === 0) return [];

    const response = await gatewayPost<{
      status?: string;
      balances?: Record<string, string>;
      errors?: Record<string, string>;
      error?: string;
    }>(this.config.gateways, '/l1-native-balance', {
      network: chain,
      addresses: wallets.map((w) => w.address),
    });
    if (response?.status !== 'ok') {
      throw new Error(response?.error ?? 'Reading L1 wallet balances failed.');
    }

    return wallets.map((w) => {
      const raw = response.balances?.[w.address] ?? null;
      return {
        wallet: w,
        raw,
        amount: raw === null ? null : fromRawAmount(raw, nativeDecimals),
      };
    });
  }

  /**
   * A single L1 deposit's status - the read-side counterpart to a webhook a
   * receiving agent never gets to see directly. Two independent, best-effort
   * signals:
   *
   *  - Has VARNIR credited it? `MinigateTransport.resolveL1Deposit` (GET
   *    `/d/{txHash}` - routes.ts) only resolves once Varnir.Deposit's
   *    commit() has actually run - see its own doc comment. It talks to one
   *    gateway at a time, so this tries every configured gateway in turn.
   *  - Has the chain even SEEN it? An independent RPC cross-check via
   *    minigate's `GET /pull-verify/{network}/{txHash}` (routes.ts,
   *    pull-providers.ts) - read-only, no signature needed, same trust level
   *    as any other public chain read.
   *
   * `status` is 'unknown' rather than a hard "not found" when neither
   * answers yes - see `VarnirDepositStatus.status`'s own doc comment for why
   * that is not proof the deposit never happened.
   */
  async getDeposit(chain: VarnirChainInput | VarnirLedgerCode, txHash: string): Promise<VarnirDepositStatus> {
    const alias = chainAlias(chain);

    let credited: {umid: string; userStream: string | null} | null = null;
    for (const baseUrl of this.config.gateways) {
      credited = await new MinigateTransport({baseUrl}).resolveL1Deposit(txHash);
      if (credited) break;
    }
    if (credited) {
      return {chain: alias, txHash, status: 'confirmed', umid: credited.umid, userStream: credited.userStream, l1: null};
    }

    let l1: VarnirDepositStatus['l1'] = null;
    try {
      const result = await gatewayGet<{
        provider: string;
        lookup: {found: boolean; blockNumber: number | null; status: 'success' | 'failed' | null};
      }>(this.config.gateways, `/pull-verify/${encodeURIComponent(alias)}/${encodeURIComponent(txHash)}`);
      l1 = {provider: result.provider, blockNumber: result.lookup.blockNumber, status: result.lookup.status};
    } catch {
      // No configured pull provider covers this chain, or none of them could
      // find it right now - see this method's own doc comment on why that
      // reports 'unknown', not a hard "not found".
    }

    return {chain: alias, txHash, status: l1 ? 'pending' : 'unknown', umid: null, userStream: null, l1};
  }

  /**
   * An identity's transaction history, from the platform's own
   * `/transactions` route. That route is served by the scanner's D1-backed
   * activity feed (the scanner's app/api/transactions/route.ts) with a
   * local sqlite cache in the gateway as the ~1% fallback - never by the
   * chain event store, so the SDK no longer has an `UnindexedFallback`
   * ({unknown:1}) shape to narrow. `limit` is capped at 100 server-side
   * regardless of what is passed.
   *
   * Defaults to THIS identity (`this.identity`) so plain
   * `listTransactions()` reads your own history. Pass `identity` explicitly
   * to read someone else's - the filter is public (the explorer renders the
   * same feed), not a credential boundary.
   */
  async listTransactions(options?: {identity?: string; from?: number; limit?: number}): Promise<TransactionSummary[]> {
    const identity = options?.identity ?? this.identity;
    const from = options?.from ?? 0;
    const limit = options?.limit ?? 25;
    const body = await gatewayGet<unknown>(
      this.config.gateways,
      `/transactions?identity=${encodeURIComponent(identity)}&from=${from}&limit=${limit}`,
    );
    // Defensive: a gateway bug that returns a non-array becomes an empty
    // list, mirroring MinigateTransport.listTransactions - callers always
    // get rows.
    if (!Array.isArray(body)) {
      return [];
    }
    return body.map(row => toTransactionSummary(row as Record<string, unknown>));
  }

  /**
   * One submitted transfer's receipt, or `null` while it is still working
   * its way through the gateway's presign queue. "Not found" and "not
   * finished yet" are the same answer from that route, by design, so both
   * come back as null rather than as an error.
   *
   * Once non-null, check `.success`: Varnir.ConfirmWithdraw writes the
   * terminal outcome via `setState` regardless of whether it succeeded, so a
   * refunded, FAILED withdrawal is a receipt too - `success: false` - not a
   * lack of one. `waitForTransfer` acts on this distinction for you.
   */
  async getTransfer(umid: string): Promise<Receipt | null> {
    try {
      const body = await gatewayGet<Receipt | string>(
        this.config.gateways,
        `/receipt/${encodeURIComponent(umid)}`,
      );
      // A bare, unquoted plain-text body ('Invalid UMID') is this route's
      // way of saying no, even on a 200 - see gateway-get.ts.
      return typeof body === 'string' ? null : body;
    } catch {
      return null;
    }
  }

  /**
   * Polls getTransfer until the transfer reaches a terminal state.
   *
   * Resolves on a successful receipt exactly as before (`receipt.success`
   * `true` or absent, for a receipt shape predating that field). Throws on
   * timeout exactly as before. NEW: rejects immediately, without waiting for
   * the timeout, the moment a receipt reports `success: false` - the
   * terminal outcome Varnir.ConfirmWithdraw writes for a withdrawal that
   * failed on L1 and was refunded back onto L2 (see routes.ts's `/receipt/*`
   * handler). Before this, a caller had no way to learn that short of
   * inspecting `getTransfer`'s own result by hand; a plain `await
   * waitForTransfer(umid)` either hung until timeout or - worse - resolved
   * as if the withdrawal had gone through.
   */
  async waitForTransfer(
    transfer: string | {umid: string; hold?: TransferHold},
    options?: {timeoutMs?: number; intervalMs?: number},
  ): Promise<Receipt> {
    const umid = typeof transfer === 'string' ? transfer : transfer.umid;
    // A payment held by the new-recipient protection will not produce a
    // receipt for up to 24 hours - far past any sensible timeout - so it is
    // refused at once with the hold named, instead of polled. Only a hold
    // this call can SEE counts: the one passed in, or one this client's own
    // send() reported. Its state is re-read first (it may have been sped up
    // or cancelled since); a read that fails falls back to what was known.
    const knownHold = (typeof transfer === 'string' ? undefined : transfer.hold) ?? this.knownHolds.get(umid)?.hold;
    if (knownHold) {
      const hold = (await this.getTransferHold(knownHold.id).catch(() => null)) ?? knownHold;
      // Released is final (a released hold cannot be cancelled), so there is nothing left to remember.
      if (hold.state === 'released' || hold.state === 'released-early') this.forgetHold(hold.id);
      if (hold.state === 'held') {
        throw new VarnirError(
          'WITHDRAWAL_HELD',
          `Transfer ${umid} is held until ${hold.until}: it is the first payment to this recipient, and new-recipient protection holds it for 24 hours. ` +
            `Nothing has gone out yet. The owner can cancel it or speed it up with the emailed code (cancelHeldTransfer / speedUpTransfer on hold ${hold.id}).`,
          {holdId: hold.id, holdUntil: hold.until},
        );
      }
      if (hold.state === 'cancelled') {
        throw new VarnirError(
          'CONTRACT_REJECTED',
          `Transfer ${umid} was held and then cancelled (hold ${hold.id}); the full amount went back to the sender's balance.`,
        );
      }
      // released / released-early: it now goes through the normal queue.
    }
    const timeoutMs = options?.timeoutMs ?? 120_000;
    const intervalMs = options?.intervalMs ?? 2_000;
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const receipt = await this.getTransfer(umid);
      if (receipt) {
        if (receipt.success === false) {
          const gasFee = receipt.confirmed?.gasFee;
          throw new VarnirError(
            'CONTRACT_REJECTED',
            `Transfer ${umid} failed on-chain and was refunded` + (gasFee ? ` (gas fee ${gasFee} charged)` : '') + '.',
          );
        }
        return receipt;
      }
      await delay(intervalMs);
    }
    throw new Error(`Transfer ${umid} had not completed after ${timeoutMs}ms.`);
  }

  /**
   * Creates an invoice ON THE LEDGER (Varnir.Invoices `create`): this identity builds and signs the `create` with its
   * own owner key and sends it to the ledger nodes; then the scanner is given the display copy (`registerInvoice`).
   *
   * The ledger holds only the wallet, network, token, amount and expiry; `name`, `description`, `reference` and
   * `callbackUrl` are the scanner's display copy. `amount` is a human decimal scaled at the asset's decimals;
   * `currency` is 'native', a registry token address or its unambiguous symbol, resolved from the token registry
   * stream read on the ledger nodes (never a gateway).
   *
   * One invoice is paid to ONE wallet. By default a wallet this account already owns on `chain` is reused (the first
   * that can take it), and only when none can is one claimed. `walletId` names one; `newWallet: true` always claims.
   * The pay-to address is the wallet's AGREED ledger state, never the gateway's listing. A second open invoice for the
   * same amount and asset on a wallet is refused by default (`error.nextFreeAmount`, computed locally from an agreed
   * read); `onAmountTaken: 'nextFree'` takes it (`amountAdjusted`).
   *
   * Retrying after a lost reply: pass `fixedExpireAt` (the retry token, a few minutes ahead, unique per request) from
   * the start, and on NODE_UNREACHABLE / OUTCOME_UNKNOWN call again with the same arguments and the same token: the
   * first call's invoice is looked up on the ledger before anything is signed. Without a token there is no lookup:
   * every unknown outcome is OUTCOME_UNKNOWN (check `listInvoices()` before creating another). The full rules are
   * the SDK ledger-invoices design section 6b.
   *
   * Invoice reads need 2 agreeing ledger nodes unless the invoices contract is the testnet's (or
   * `allowSingleNodeInvoiceReads`). Only the identity's own owner key may create one: an apiKey-only client gets
   * NOT_OWNER. A tenancy member gets a member-signed tenancy invoice when its tenancy allows them
   * (`invoiceFee.memberSigned`), and VALIDATION otherwise (every invoice is member-signed; there is no gateway path). A network with no `invoices` contract is
   * VALIDATION naming `createScannerInvoice`.
   */
  async createInvoice(options: CreateInvoiceOptions): Promise<VarnirInvoice> {
    return this.ledgerInvoices.createInvoice(options);
  }

  /**
   * Cancels an open ledger invoice this identity created (Varnir.Invoices `cancel`), read from the ledger nodes for its
   * wallet. NOT_FOUND (the nodes agree it is absent), NOT_OWNER (another identity made it), ALREADY_SETTLED (paid,
   * cancelled or expired). Nothing is sent to the scanner: its copy follows the ledger's `invoice-cancelled` event.
   */
  async cancelInvoice(invoiceId: string, options?: {fixedExpireAt?: number}): Promise<VarnirInvoiceCancel> {
    return this.ledgerInvoices.cancelInvoice(invoiceId, options);
  }

  /**
   * Pays an open ledger invoice, hub or tenancy, from this identity's ledger balance (Varnir.CryptoTransfer
   * `payinvoice`): one transaction, no L1 transfer. Refuses before signing when it cannot be paid (see
   * LedgerInvoices.payInvoice). A tenancy member's payment always carries its tenancy's tag (automatic for a member of
   * the invoice's own tenancy; `tenant: {id}` for any other) and its fee `payerFee`; a tenancy invoice's merchant gets
   * the amount less `serviceFee` (at most). While the ledger switch `payInvoice.enabled` is off the ledger refuses it.
   * A first payment to this merchant is held for 24 hours: `held: true` with `holdId` and `holdUntil` (debited, the
   * invoice reserved, `cancelHeldTransfer` returns it). Over a co-sign or treasury threshold nothing moves and
   * `proposal` is set: an untagged hub invoice payment, and (M-B, tag-free fees on) a member's tagged payment, whose
   * tenancy fee the raise holds in escrow (`proposal.tenantFee`); any other payment that names a tenancy is refused
   * instead. `confirmTransfer` confirms the proposal. `send()` never routes here.
   */
  async payInvoice(invoiceId: string, options?: PayInvoiceOptions): Promise<VarnirInvoicePayment> {
    const paid = await this.ledgerInvoices.payInvoice(invoiceId, options);
    const {proposal, hold} = await this.inspectCreated(paid.response, 'l2');
    if (hold) this.rememberHold(paid.umid, hold);
    return {
      invoiceId: paid.invoiceId,
      umid: paid.umid,
      held: !!hold,
      ...(hold ? {holdId: hold.id, holdUntil: hold.until} : {}),
      ...(proposal ? {proposal: {id: proposal.id, umid: proposal.umid, ...(proposal.tenantFee ? {tenantFee: proposal.tenantFee} : {})}} : {}),
      serviceFee: paid.serviceFee,
      payerFee: paid.payerFee,
      shardIds: paid.shardIds,
    };
  }

  /**
   * What payInvoice would sign, read and checked the same way, without signing (no owner key needed): the invoice's
   * kind, the tenancy tag the payment would carry (`payerTenantId`), `serviceFee` and `payerFee`. Throws the refusals
   * payInvoice throws before signing. The approval check (co-signer, treasury, a key's spending policy) runs only with
   * `publicKeyHex`. A wallet shows the quote, then pays with `maxPayerFee: quote.payerFee` (and the same `tenant`).
   */
  async quotePayInvoice(invoiceId: string, options?: QuotePayInvoiceOptions): Promise<VarnirInvoicePayQuote> {
    return this.ledgerInvoices.quotePayInvoice(invoiceId, options);
  }

  /**
   * Saves the scanner's display copy (name, description, reference, webhook URL) of a ledger invoice this identity
   * created. createInvoice does this itself; call it again after `registered: false` once the cause is fixed (never
   * create the invoice again).
   */
  async registerInvoice(invoiceId: string, options: RegisterInvoiceOptions): Promise<Record<string, unknown>> {
    return this.ledgerInvoices.registerInvoice(invoiceId, options);
  }

  /** Ledger node reads for invoices: `quorum` agreeing nodes, never the gateway fallback. */
  private async invoiceNodeRead(ids: string[], quorum: number): Promise<Map<string, {doc: Record<string, unknown> | null; why: string}>> {
    const reads = await readStreamsFromNodes(this.config.ledgerNodes, [...new Set(ids)], {quorum});
    const out = new Map<string, {doc: Record<string, unknown> | null; why: string}>();
    for (const id of ids) {
      const r = reads.get(id)!;
      if (r.ok) out.set(id, {doc: r.doc, why: r.doc ? '' : quorum === 1 ? 'not found on the ledger node read' : `not found on ${quorum} agreeing nodes`});
      else out.set(id, {doc: null, why: r.reason});
    }
    return out;
  }

  /** Sends a signed invoice entry to the ledger nodes (a tenancy write enters at the tenancy's node). */
  private async invoiceSend(entry: {$sigs: Record<string, string>; $tx: Record<string, unknown>}, entryLabel?: string): Promise<LedgerResponse> {
    return entryLabel ? sendToStreamNode(this.config.ledgerNodes, entry, {tenantId: entryLabel}) : sendToAnyNode(this.config.ledgerNodes, entry);
  }

  /** A signed POST to the scanner (the body signed is the body sent); a refusal is a classified VarnirError. */
  private async invoiceApiPost(path: string, routeTag: string, body: Record<string, unknown>): Promise<unknown> {
    const signingKey = this.signingKeyForApi();
    const bodyText = JSON.stringify(body);
    let response: Response;
    try {
      response = await fetch(`${this.config.apiBaseUrl}${path}`, {
        method: 'POST',
        headers: {'content-type': 'application/json', ...buildApiKeyAuthHeaders(routeTag, bodyText, signingKey.publicKeyHex, signingKey.privateKeyHex)},
        body: bodyText,
      });
    } catch (error) {
      throw new VarnirError('NODE_UNREACHABLE', `The scanner did not answer ${routeTag}: ${error instanceof Error ? error.message : String(error)}`, {cause: error});
    }
    const parsed = (await response.json().catch(() => null)) as {error?: string} | null;
    const planRefusal = parsePlanLimit(parsed);
    if (planRefusal) throw new VarnirError('PLAN_LIMIT', planRefusal.error, {planLimit: planRefusal});
    if (!response.ok || parsed === null || typeof parsed !== 'object') {
      const message = (parsed && typeof parsed.error === 'string' ? parsed.error : undefined) ?? `${routeTag} failed (HTTP ${response.status}).`;
      throw new VarnirError(classifyRejectionMessage(message), message);
    }
    return parsed;
  }

  /**
   * Raises a SCANNER-ONLY invoice (`POST /api/invoices`): a row in the scanner's database and nothing on the ledger,
   * so the scanner (not the ledger) decides what pays it. A fallback, not the default: use it only where the scanner
   * has not switched invoices onto the ledger (no `invoices` contract in the config). A scanner that has (testnet,
   * from 2026-11-26) refuses it with INVOICE_ON_LEDGER. `createInvoice` is the ledger invoice.
   *
   * Signed with this client's own key by default - your onboarding key if
   * you have one (`privateKeyHex`), or the API key you built this client
   * from otherwise (`apiKey`) - nothing is registered or generated on your
   * behalf. Scope-gated on `invoices:create`.
   */
  async createScannerInvoice(options: CreateScannerInvoiceOptions): Promise<VarnirInvoice> {
    if (options.wallets && options.newWallets) throw new Error('Give either wallets or newWallets, not both.');
    const newWallets = options.newWallets ? await this.createInvoiceWallets(options.newWallets, options.currency ?? 'native') : null;
    const walletIds = newWallets
      ? newWallets.map((wallet) => wallet.id)
      : (options.wallets ?? []).map((wallet) => (typeof wallet === 'string' ? wallet : wallet.id));
    if (walletIds.length === 0) throw new Error('At least one wallet is required.');

    const signingKey = this.signingKeyForApi();
    // 'owner' lets the server recognise a signature from your OWN
    // onboarding key without any ledger read - see signingKeyForApi's own
    // comment. It is no longer merely harmless to include, it is REQUIRED:
    // with the D1 api_keys store retired there is no lookup-by-public-key
    // left, so a request naming no owner has nothing to check the signature
    // against and is refused. A signature from a separate offledger key
    // won't match this identity's hash, and the server then checks it
    // against the identity's authorities on the ledger.
    //
    // The signature is over this exact string, so it is built once and
    // that same string is sent - re-serialising a parsed object is not
    // guaranteed to round-trip identically (key order).
    const bodyText = JSON.stringify({
      owner: this.identity,
      walletIds,
      name: options.name,
      amount: options.amount,
      currency: options.currency ?? 'native',
      ...(options.description ? {description: options.description} : {}),
      ...(options.reference ? {reference: options.reference} : {}),
      ...(options.callbackUrl ? {callbackUrl: options.callbackUrl} : {}),
      // Marks the wallets as this invoice's own (the scanner records them as
      // invoice wallets, and refuses one any other invoice already uses).
      ...(newWallets ? {newWallets: true} : {}),
    });

    // A failure after the new wallets were assigned names the first of them: they are this identity's now.
    const failed = (error: VarnirError): VarnirError => {
      if (newWallets) error.walletId = newWallets[0]!.id;
      return error;
    };
    const response = await fetch(`${this.config.apiBaseUrl}/api/invoices`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...buildApiKeyAuthHeaders('POST /api/invoices', bodyText, signingKey.publicKeyHex, signingKey.privateKeyHex),
      },
      body: bodyText,
    }).catch((error: unknown) => {
      // It may have been created; the same call again creates a second one.
      const message = `The scanner did not answer POST /api/invoices: ${error instanceof Error ? error.message : String(error)}`;
      throw failed(new VarnirError('NODE_UNREACHABLE', message, {cause: error, retryable: false}));
    });
    const body = (await response.json().catch(() => null)) as {id?: string; url?: string; error?: string} | null;
    const planRefusal = parsePlanLimit(body);
    if (planRefusal) throw failed(new VarnirError('PLAN_LIMIT', planRefusal.error, {planLimit: planRefusal}));
    if (!response.ok || !body?.id || !body.url) {
      // Classified, not a plain Error: this route is scope-gated
      // (verifyApiKeyAuth's 'invoices:create'), so a key without that
      // permission must surface as SCOPE_DENIED. Message is unchanged.
      const message = body?.error ?? `Creating the invoice failed (HTTP ${response.status}).`;
      throw failed(new VarnirError(classifyRejectionMessage(message), message));
    }
    return {
      id: body.id,
      path: body.url,
      url: `${this.config.apiBaseUrl}${body.url}`,
      ...(newWallets ? {wallets: newWallets} : {}),
    };
  }

  /**
   * The fresh wallets for `createScannerInvoice({newWallets})`: one per distinct
   * chain, all assigned in one AssignOwner transaction signed by this
   * identity (claimAndAssign), then waited for in the wallet index, since the
   * invoice route checks ownership there. The shape is checked before
   * anything is claimed, so an obviously invalid request uses up no wallets;
   * a refusal only the invoice route can make (a plan cap, a currency the
   * chain doesn't offer) still comes after the wallets exist.
   */
  private async createInvoiceWallets(spec: CreateInvoiceNewWallets, currency: string): Promise<VarnirWallet[]> {
    const seen = new Set<string>();
    if (!Array.isArray(spec?.chains)) throw new Error('newWallets.chains must be a list of chains.');
    const chains = spec.chains.filter((chain) => {
      const code = chainConfig(chain).ledgerCode;
      if (seen.has(code)) return false;
      seen.add(code);
      return true;
    });
    if (chains.length === 0) throw new Error('newWallets needs at least one chain.');
    if (currency === 'native' && chains.length > 1) {
      throw new Error("A native-coin invoice belongs to one network - give one chain, or use currency 'USDT'.");
    }
    const keyMethod: KeyMethod = spec.keyMethod ?? 'standard';
    if (keyMethod !== 'standard') throw new Error("Invoice wallets are Standard wallets - leave out newWallets.keyMethod or give 'standard'.");
    // Priced by the invoice's currency class: a token invoice's sweep costs more on some chains.
    const invoice = {asset: currency === 'native' ? ('native' as const) : ('token' as const)};
    const wallets = await this.claimAndAssign(chains.map((chain) => ({chain, keyMethod, invoice})), spec.memberOf);
    await this.waitForWalletIndex(wallets.map((wallet) => wallet.id));
    return wallets;
  }

  /**
   * Every invoice this identity has raised, newest first, each carrying its
   * own paid/unpaid status - what a selling agent polls to learn it got
   * paid, since `createInvoice` alone only ever returns the freshly-created,
   * always-unpaid state.
   *
   * Backed by `GET /api/users/:id/invoices`
   * (the scanner's app/api/users/[id]/invoices/route.ts), the same route
   * the /wallet app's own invoices list reads.
   *
   * SIGNED: identity ids are public, so the route refuses an unsigned read -
   * it used to let anyone list any merchant's invoices. Signs with the
   * identity's own key, or an attached key granted `invoices:create`.
   */
  async listInvoices(): Promise<VarnirInvoiceRecord[]> {
    const signingKey = this.signingKeyForApi();
    const response = await fetch(`${this.config.apiBaseUrl}/api/users/${encodeURIComponent(this.identity)}/invoices`, {
      headers: buildApiKeyAuthHeaders(
        'GET /api/users/:id/invoices',
        '',
        signingKey.publicKeyHex,
        signingKey.privateKeyHex,
      ),
    });
    const body = (await response.json().catch(() => null)) as InvoiceListRow[] | {error?: string} | null;
    if (!response.ok || !Array.isArray(body)) {
      const message =
        (body && !Array.isArray(body) ? body.error : undefined) ?? `Listing invoices failed (HTTP ${response.status}).`;
      throw new VarnirError(classifyRejectionMessage(message), message);
    }
    return body.map(toInvoiceRecord);
  }

  /**
   * One invoice by id, with its paid/unpaid status - or `null` if this
   * identity has no invoice with that id.
   *
   * There is no dedicated single-invoice route: the scanner's `app/api/
   * invoices/route.ts` only has the create POST, and the hosted `/pay/[id]`
   * page reads straight off the database rather than through an API. So
   * this is `listInvoices()` filtered client-side - the same one request a
   * caller doing that themselves would make.
   */
  async getInvoice(id: string): Promise<VarnirInvoiceRecord | null> {
    const invoices = await this.listInvoices();
    return invoices.find((invoice) => invoice.id === id) ?? null;
  }

  /**
   * Hands an already-attached key pair to this client so REST calls sign with
   * it instead of the identity's own onboarding key.
   *
   * Attach the key once - `addKey({role: 'offledger', scopes})`, or the wallet
   * UI's own keys card, both of which register it as an authority on this
   * identity's ledger stream - keep the private half somewhere of your own,
   * and pass both halves back here every time you construct a client for this
   * identity. Nothing is generated or registered by this call; it only chooses
   * which key signs.
   *
   * THAT CUTS BOTH WAYS. The attached key is scoped - that is the point of it
   * - so every LATER call on this client is scoped too, including ones that
   * have nothing to do with why you attached it. Using a key with only
   * `invoices:create` and then calling `setWebhookUrl` fails with "does not
   * have the 'webhooks:manage' permission", even though you are still holding
   * the onboarding key that would have been allowed. Call `useOwnKey()` to
   * switch this client back.
   */
  useApiKey(keyPair: KeyPairHex): void {
    // Validated, because the unvalidated version reached the exact state
    // useOwnKey() refuses to create: `useApiKey(undefined)` on an
    // API-key-only client left it with no signing key at all and no way back
    // - permanently unable to make a single API call. A guard on one method
    // and not its sibling is not a guard.
    if (!keyPair?.privateKeyHex || !keyPair?.publicKeyHex) {
      throw new Error('useApiKey needs both halves of the key pair (privateKeyHex and publicKeyHex).');
    }
    this.apiKey = keyPair;
  }

  /**
   * Goes back to signing with this identity's own onboarding key.
   *
   * The counterpart to `useApiKey`, and the way out of a trap that had no
   * exit before it existed: attaching a narrowly-scoped key used to be
   * one-way, so a client went on signing everything with it for the rest of
   * its life, failing calls the caller had full authority for.
   *
   * Throws rather than silently doing nothing on a client built from a
   * separate key only. Such a client has no onboarding key by construction -
   * that is the entire point of building one - so a caller asking for the
   * identity's own authority there has misunderstood something, and returning
   * quietly would leave them to discover it as a confusing permission error
   * one call later.
   *
   * This does NOT withdraw the key. It stays an authority on the identity and
   * usable by whoever holds its private half until `removeKey(publicKeyHex)`,
   * or until its own `expire` passes - switching this client back is not the
   * same as taking the key away.
   */
  useOwnKey(): void {
    if (!this.privateKeyHex) {
      throw new Error(
        'useOwnKey() switches back to this identity\'s own onboarding key, but this client was built with an API key only (see VarnirClientOptions.apiKey) and never had one. Construct a client with privateKeyHex if you need the identity\'s own authority.',
      );
    }
    this.apiKey = null;
  }

  /**
   * This identity's default deposit-notification callback - delivered for
   * any deposit that doesn't have a more specific per-invoice callback set
   * (see `createInvoice`'s own `callbackUrl`, which always wins over this
   * one). `secret` is null only if neither this nor any invoice has ever
   * needed one generated yet.
   */
  async getWebhookSettings(): Promise<VarnirWebhookSettings> {
    // Signed, unlike the other apiGet reads on this client: the response
    // carries the signing secret, so the route authenticates every method
    // (see its own doc comment). The X-Varnir-* headers make this a
    // preflighted request rather than a CORS "simple" one, which the
    // route's own OPTIONS handler already answers.
    const signingKey = this.signingKeyForApi();
    const response = await fetch(`${this.config.apiBaseUrl}/api/users/${encodeURIComponent(this.identity)}/webhook`, {
      headers: buildApiKeyAuthHeaders(
        'GET /api/users/:id/webhook',
        '',
        signingKey.publicKeyHex,
        signingKey.privateKeyHex,
      ),
    });
    const body = (await response.json().catch(() => null)) as
      | {callback_url: string | null; secret: string | null; error?: string}
      | null;
    if (!response.ok || !body) {
      // Scope-gated route ('webhooks:manage') - classify so a permission
      // refusal surfaces as SCOPE_DENIED. Message is unchanged.
      const message = body?.error ?? `Reading the webhook settings failed (HTTP ${response.status}).`;
      throw new VarnirError(classifyRejectionMessage(message), message);
    }
    return {callbackUrl: body.callback_url, secret: body.secret};
  }

  /**
   * Sets (or replaces) this identity's global default callback URL. The
   * signing secret is generated once, the first time any callback URL -
   * global or per-invoice - is set for this identity, and then kept
   * indefinitely: changing the URL later does not rotate it, so a
   * receiver's verification code doesn't have to change every time the
   * URL does. The answer's `secret` is set only when this call created it;
   * changing an existing callback answers `secret: null` (the route never
   * echoes an existing secret) - read it with `getWebhookSettings`.
   */
  async setWebhookUrl(callbackUrl: string): Promise<VarnirWebhookSettings> {
    const signingKey = this.signingKeyForApi();
    // Signed over this exact string, so it is built once and that same
    // string is sent - re-serialising a parsed object is not guaranteed to
    // round-trip identically (key order).
    const bodyText = JSON.stringify({callbackUrl});
    const response = await fetch(`${this.config.apiBaseUrl}/api/users/${encodeURIComponent(this.identity)}/webhook`, {
      method: 'PUT',
      headers: {
        'content-type': 'application/json',
        ...buildApiKeyAuthHeaders(
          'PUT /api/users/:id/webhook',
          bodyText,
          signingKey.publicKeyHex,
          signingKey.privateKeyHex,
        ),
      },
      body: bodyText,
    });
    const body = (await response.json().catch(() => null)) as
      | {callback_url: string | null; secret: string | null; error?: string}
      | null;
    if (!response.ok || !body) {
      // Scope-gated route ('webhooks:manage') - classify so a permission
      // refusal surfaces as SCOPE_DENIED. Message is unchanged.
      const message = body?.error ?? `Setting the webhook URL failed (HTTP ${response.status}).`;
      throw new VarnirError(classifyRejectionMessage(message), message);
    }
    return {callbackUrl: body.callback_url, secret: body.secret};
  }

  /** Removes the global default callback. Per-invoice callbacks already set are unaffected - each is its own row, not derived from this. */
  async deleteWebhookUrl(): Promise<void> {
    const signingKey = this.signingKeyForApi();
    const response = await fetch(`${this.config.apiBaseUrl}/api/users/${encodeURIComponent(this.identity)}/webhook`, {
      method: 'DELETE',
      headers: buildApiKeyAuthHeaders(
        'DELETE /api/users/:id/webhook',
        '',
        signingKey.publicKeyHex,
        signingKey.privateKeyHex,
      ),
    });
    if (!response.ok) {
      // Scope-gated route ('webhooks:manage') - classify so a permission
      // refusal surfaces as SCOPE_DENIED. The server's own error text is
      // preferred when it sent one (that is what carries the refusal
      // reason); the previous HTTP-status wording stays as the fallback.
      const body = (await response.json().catch(() => null)) as {error?: string} | null;
      const message = body?.error ?? `Deleting the webhook URL failed (HTTP ${response.status}).`;
      throw new VarnirError(classifyRejectionMessage(message), message);
    }
  }

  /**
   * The identity's meta doc - authorities live here - read straight off the
   * ledger via a gateway, not through any scanner-side index.
   */
  private async getIdentityMeta(): Promise<{
    authorities?: Array<{public?: string; type?: string; stake?: number; label?: string; umid?: string; hash?: string}>;
  }> {
    return gatewayGet(this.config.gateways, `/console/stream/${encodeURIComponent(this.identity + ':stream')}`);
  }

  /**
   * Prefers the authority's own `hash` (present on real ledger authorities -
   * `Varnir.Keys`' vote() already keys signatures on it); falls back to
   * `sha256(public)` hex, matching `ActiveCrypto.Hash.getHash(public)`'s
   * default algorithm/encoding - the key `Varnir.Keys`' commit() writes
   * `state.restrictions` under.
   *
   * Live-verified during Phase 2 Task 3 against a real testnet authority:
   * Activeledger's `authority.hash` and `Varnir.Keys`' `ActiveCrypto.Hash.getHash(public)`
   * are both `sha256(utf8(public))` hex (the default algorithm), so the
   * `authority.hash` primary path and the `sha256(public)` fallback below
   * resolve to the same key the contract wrote restrictions under.
   */
  private static keyHashHex(authority: {public?: string; hash?: string}): string {
    if (authority.hash) return authority.hash;
    return bytesToHex(sha256(utf8ToBytes(authority.public ?? '')));
  }

  /**
   * Whether a ledger key could CONFIRM a treasury proposal - stake >= 80,
   * excluding a read-only or off-ledger key. Keyed off `role`, not a bare
   * stake comparison: a legacy read-only key still carries stake 9000
   * (>= 80), and Varnir.CryptoTransfer's `vote()` refuses a read-only or
   * off-ledger key unconditionally, BY ROLE, before the confirm/void
   * branches are ever reached - regardless of stake. A stake-only check
   * would admit exactly that key, which the ledger then refuses anyway
   * (reproduced live: a stake-9000 key rendered a scanner Confirm button
   * that failed at the contract - the scanner's own
   * `canConfirmApproval` was fixed the same way).
   *
   * Shared by `confirmTransfer` and `voidTransfer` so the two methods
   * cannot disagree about who may act on a proposal.
   */
  private static hasTreasuryAuthority(key: VarnirLedgerKey | undefined): boolean {
    return !!key && key.stake >= 80 && key.role !== 'readonly' && key.role !== 'offledger';
  }

  /**
   * A key's role: label first, stake bands underneath as a fail-safe - the
   * same derivation the scanner's own `keyRole` uses, and for the same
   * reason. Authorities attached before the Phase 1 label scheme carry no
   * `label`, so a purely label-driven derivation reports a legacy treasury
   * (stake 80) or read-only (stake 9000) key as a plain non-signing
   * `proposer`, understating what it can still do.
   *
   * Order: owner first, on an exact `stake === 100` and never `>=` (matching
   * Varnir.Keys.ts vote()'s own test - the contract writes the
   * customer-service read role at stake 9000, so a `>=` would call every
   * read-only key the owner). Then the labels the contract writes. Then the
   * two stake fail-safes for a missing/unrecognized label: 9000 is the legacy
   * read key, and 80 is the co-sign threshold Varnir.CryptoTransfer still
   * gates on (`hasAuthorityStake(80, owner)`), so an unlabelled stake-80 key
   * really can move funds. It is reported `dual` rather than `verifier`
   * because without a label nothing narrows it to confirm-only.
   *
   * `VarnirLedgerKey['role']` is a closed union, so the scanner's
   * label-passthrough and partial-stake "signer" branches have no equivalent
   * here and land on `proposer` - the raw `stake`/`label` are returned
   * alongside for a caller that needs to tell those apart.
   */
  private static deriveKeyRole(stake: number, label: string | null): VarnirLedgerKey['role'] {
    if (stake === 100) return 'owner';
    switch (label) {
      case 'offledger':
        return 'offledger';
      case 'treasury':
        return 'dual';
      case 'verifier':
        return 'verifier';
      case 'read':
        return 'readonly';
    }
    if (stake >= 9000) return 'readonly';
    if (stake >= 80) return 'dual';
    return 'proposer';
  }

  /**
   * gatewayGet answers with whatever the node sent: minigate's not-found and
   * error paths reply with a bare, unquoted plain-text string (even on a 200 -
   * see gateway-get.ts), or with a `{notFound}`/`{error}` object. Reading
   * `.authorities` off either silently yields `undefined`, which would make a
   * transient node failure indistinguishable from "this identity has no keys".
   * Same guard shape as getTransferProposal's and getTransfer's.
   */
  private static requireStreamDoc<T>(doc: T, what: string): T {
    if (!doc || typeof doc !== 'object') {
      throw new VarnirError('NOT_FOUND', `${what} could not be read: the gateway answered ${JSON.stringify(doc)}.`);
    }
    const {notFound, error} = doc as {notFound?: boolean; error?: string};
    if (notFound || error) {
      throw new VarnirError('NOT_FOUND', `${what} could not be read: ${error ?? 'the gateway reported it as not found'}.`);
    }
    return doc;
  }

  /**
   * This identity's own authority keys - lifts the "keep your own record"
   * limitation on `addKey`: a caller can read back what actually got
   * attached (stake/role/scopes/policy) instead of trusting its own local
   * log.
   *
   * The single source per the unified-keys design: a direct read of the
   * identity's `:stream` meta authorities joined with its state
   * `restrictions`, on the key hash - not the scanner's
   * `/api/users/:id/ledger-keys` route (Phase 3), which filters the owner
   * out and carries no scopes/policy. EVERY authority is returned, including
   * the stake-100 owner/onboarding key, flagged `isOwner: true`.
   *
   * READ CONSISTENCY - read this before trusting a result taken straight
   * after a key mutation (`addKey`/`removeKey`). The two halves of this
   * answer come from two
   * INDEPENDENT gateway reads: the authorities from the identity's meta doc,
   * the `restrictions` (scopes/policy) from its state stream. Each may be
   * served by a different node, and a node's local view is not necessarily
   * consensus-confirmed yet, so the two can reflect different points in time.
   * Right after `addKey({scopes, policy})` commits, that means a key can come
   * back present but with `scopes: []` / `policy: null` - the authority read
   * landed on a caught-up node and the restrictions read did not. It is a
   * stale read, not a key that was attached without its policy.
   *
   * A caller that needs the attached scopes/policy immediately after a
   * mutation should re-read until the expected shape appears (poll/retry)
   * rather than trust the first result - and must never treat an empty
   * `scopes`/null `policy` from a single read as proof that no policy is
   * attached (e.g. before re-attaching one, or when displaying a key as
   * unrestricted).
   */
  async listLedgerKeys(): Promise<VarnirLedgerKey[]> {
    const [rawMeta, rawState] = await Promise.all([this.getIdentityMeta(), this.getIdentityStream()]);
    // Both reads must have produced a real document: a node's not-found/error
    // reply would otherwise be read as an identity with no keys at all.
    const meta = VarnirClient.requireStreamDoc(rawMeta, `listLedgerKeys: the authorities for '${this.identity}'`);
    const state = VarnirClient.requireStreamDoc(rawState, `listLedgerKeys: the stream state for '${this.identity}'`);
    const restrictions = (state as {restrictions?: Record<string, KeyRestrictions>}).restrictions ?? {};
    return (meta.authorities ?? [])
      .filter((a): a is {public: string; type?: string; stake?: number; label?: string; umid?: string; hash?: string; expire?: string} => typeof a.public === 'string')
      .map((a) => {
        const r = restrictions[VarnirClient.keyHashHex(a)] ?? ({} as Partial<KeyRestrictions>);
        const stake = typeof a.stake === 'number' ? a.stake : 0;
        const label = typeof a.label === 'string' && a.label ? a.label : null;
        // The exact genesis-owner check, matching Varnir.Keys.ts vote()'s own
        // `authority.stake === 100` test - not >= 100. The contract also
        // deliberately writes the customer-service "read" role at stake:9000
        // (vote() gates read-only access on hasAuthorityStake(9000)), so a
        // >= comparison here would misclassify every read-only key as owner.
        const isOwner = stake === 100;
        const role = VarnirClient.deriveKeyRole(stake, label);
        // Authority expiry (Activeledger 4.8.0+). An authority carrying no
        // `expire` NEVER EXPIRES - `isAuthorityExpired` implements the
        // engine's own fail-open rule, which is NOT the fail-closed rule
        // `isProposalExpired` uses a few hundred lines up. Almost every key
        // on the network today has no `expire`, so getting this backwards
        // would report every identity as fully locked out.
        const expire = typeof a.expire === 'string' && a.expire ? a.expire : null;
        return {
          publicKey: a.public,
          type: a.type ?? 'unknown',
          stake,
          label,
          umid: typeof a.umid === 'string' && a.umid && a.umid !== a.public ? a.umid : null,
          role,
          isOwner,
          scopes: r.scopes ?? [],
          policy: r.policy ?? null,
          expire,
          isExpired: isAuthorityExpired(expire),
        } satisfies VarnirLedgerKey;
      });
  }

  /**
   * The key pair to sign a Varnir-API request with: an explicitly attached
   * key if one was set (`useApiKey`, or the `apiKey` constructor option)
   * takes priority since that's a deliberate choice; otherwise this client's
   * own onboarding key, which the server recognises directly (see
   * `createInvoice`'s own comment) - nothing to attach at all. Unreachable
   * without either, since the constructor requires at least one.
   */
  private signingKeyForApi(): KeyPairHex {
    if (this.apiKey) return this.apiKey;
    if (this.privateKeyHex && this.publicKeyHex) {
      return {privateKeyHex: this.privateKeyHex, publicKeyHex: this.publicKeyHex};
    }
    throw new Error('This client has no signing key at all - construct with privateKeyHex or apiKey.');
  }

  /**
   * Waits for newly assigned wallets to reach Varnir's own wallet index.
   *
   * Polls the exact source the invoice route itself checks, rather than
   * something that resolves sooner: the index is fed asynchronously by the
   * gateway pushing a `wallet-assigned` event, so a live ledger read would
   * come back true seconds before an invoice against that wallet stops
   * failing with "Every wallet must belong to this identity."
   *
   * The assignment has committed by now, so a timeout is never retryable: the
   * same call again would claim another wallet. It names the wallets instead.
   */
  private async waitForWalletIndex(walletIds: string[], timeoutMs = VarnirClient.walletIndexTimeoutMs): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const wallets = await this.listWallets().catch(() => [] as VarnirWallet[]);
      if (walletIds.every((id) => wallets.some((wallet) => wallet.id === id))) return;
      await delay(1_000);
    }
    const error = new VarnirError(
      'NODE_UNREACHABLE',
      `Wallet ${walletIds.join(', ')} was assigned on-chain but has not reached Varnir's wallet index after ${timeoutMs}ms. It is yours: use it, do not claim another.`,
      {retryable: false},
    );
    error.walletId = walletIds[0];
    throw error;
  }

  /** How long waitForWalletIndex waits by default. Not readonly so tests can shorten it. */
  private static walletIndexTimeoutMs = 30_000;

  private async apiGet<T>(path: string): Promise<T> {
    // Deliberately no extra request headers: this has to stay a CORS
    // "simple request" so a browser sends it without a preflight, and the
    // route it hits already answers no-store.
    const response = await fetch(`${this.config.apiBaseUrl}${path}`);
    if (!response.ok) throw new Error(`GET ${path} responded ${response.status}.`);
    return (await response.json()) as T;
  }

  // ── New-recipient withdrawal hold (the new-recipient hold design) ─────
  //
  // The holdrelease/holdcancel/holdconfig/holdlearn entries of
  // Varnir.CryptoTransfer, signed by this identity: `$i.owner` first, the
  // acted-on hold stream on `$o.hold`, `$r` last, like `void`. The contract
  // is inert until its kill switch (contract data newAddressHold.enabled) is
  // on.

  private rememberHold(umid: string, hold: TransferHold, now: number = Date.now()): void {
    // Lazily, from the oldest: an entry older than a hold lasts names a hold that has ended by itself.
    for (const [oldUmid, entry] of this.knownHolds) {
      if (now - entry.at < HOLD_MS) break;
      this.forgetUmid(oldUmid);
    }
    this.forgetUmid(umid); // re-inserted at the end, as the newest
    this.knownHolds.set(umid, {hold, at: now});
    this.knownHoldUmids.set(hold.id, umid);
    while (this.knownHolds.size > VarnirClient.KNOWN_HOLDS_CAP) {
      const oldest = this.knownHolds.keys().next().value as string;
      this.forgetUmid(oldest);
    }
  }

  private forgetUmid(umid: string): void {
    const entry = this.knownHolds.get(umid);
    if (!entry) return;
    this.knownHolds.delete(umid);
    if (this.knownHoldUmids.get(entry.hold.id) === umid) this.knownHoldUmids.delete(entry.hold.id);
  }

  /**
   * Whether this client's ledger key is the identity's OWNER key (stake
   * 100). An owner key hashes to its identity (`computeIdentity`, the same
   * hash Varnir.Onboard and a finalized recovery mint the id with), which
   * answers without a read; otherwise the authority list is checked, for an
   * owner key that does not hash to the id.
   */
  private async signsWithOwnerKey(action: string): Promise<boolean> {
    this.requireLedgerKey(action);
    const wire = onWirePublicKey(this.publicKeyHex as string).publicKey;
    try {
      if (VarnirClient.computeIdentity(wire) === this.identity.toLowerCase()) return true;
    } catch {
      // Not hashable as a key: fall through to the authority list.
    }
    const own = (await this.listLedgerKeys().catch(() => [] as VarnirLedgerKey[])).find((k) =>
      samePublicKey(k.publicKey, wire),
    );
    return own?.stake === 100;
  }

  /**
   * Signs and submits one hold entry against Varnir.CryptoTransfer as this identity. `entryTenant`: the entry writes a
   * tenant's shard (a release naming `$o.tenant`), so it enters at that tenant family's node like every tenant write.
   */
  private async submitHoldTx(
    entry: 'holdrelease' | 'holdcancel' | 'holdconfig' | 'holdlearn' | 'tradingconfig',
    action: string,
    $tx: Record<string, unknown>,
    entryTenant?: string,
  ): Promise<LedgerResponse & {$umid: string}> {
    const tx = {
      $sigs: {} as Record<string, string>,
      $tx: {
        $contract: contractRef(this.config.contracts.cryptoTransfer),
        $namespace: this.config.namespace,
        $entry: entry,
        ...$tx,
      },
    };
    // Time-bound and make the tx unique BEFORE signing - see stampExpiry.
    stampExpiry(tx.$tx as {$expire?: number});
    tx.$sigs[this.identity] = signPayload(tx.$tx, this.requireLedgerKey(action));
    const response = entryTenant
      ? await sendToStreamNode(this.config.ledgerNodes, tx, {tenantId: entryTenant})
      : await sendToAnyNode(this.config.ledgerNodes, tx);
    if (!response.$umid) {
      throw new Error(`The ledger accepted the ${action} but returned no transaction id to track it by.`);
    }
    return response as LedgerResponse & {$umid: string};
  }

  // ─── wallet check ─────────────────────────────────────────────────────

  /** How long checkWallet waits between "hold placed" and "the backend sees it" retries (tests shorten it). */
  private static walletCheckRetryDelayMs = 1_500;

  /**
   * The flow's view of this client. Checks are owner-only (spec §11): the
   * hold is a Varnir.Plans owner entry, so both it and every check request
   * are signed with the identity's own onboarding key, never an attached
   * scoped key.
   */
  private walletCheckContext(method: string): WalletCheckContext {
    const privateKeyHex = this.requireLedgerKey(method);
    const publicKeyHex = this.publicKeyHex!;
    return {
      identity: this.identity,
      apiBaseUrl: this.config.apiBaseUrl,
      retryDelayMs: VarnirClient.walletCheckRetryDelayMs,
      sign: (routeTag, bodyText) => buildApiKeyAuthHeaders(routeTag, bodyText, publicKeyHex, privateKeyHex),
      submitHold: async (owner) => {
        const {plans, plansConfig} = this.config.contracts;
        const tx = {
          $sigs: {} as Record<string, string>,
          $tx: {
            $contract: contractRef(plans!),
            $namespace: this.config.namespace,
            $entry: 'holdService',
            // Exactly what Varnir.Plans runHoldService reads off `$i.owner`.
            $i: {owner: {$stream: this.identity, ...owner}},
            $o: {},
            $r: {config: plansConfig!},
          },
        };
        stampExpiry(tx.$tx as {$expire?: number});
        tx.$sigs[this.identity] = signPayload(tx.$tx, privateKeyHex);
        const response = await sendToAnyNode(this.config.ledgerNodes, tx);
        if (!response.$umid) throw new Error('The ledger accepted the credit hold but returned no transaction id.');
        return response.$umid;
      },
    };
  }

  /** Refuses before anything is sent when this network has no Plans ids to sign a hold against. */
  private requirePlans(): void {
    const {plans, plansConfig} = this.config.contracts;
    if (!plansConfigured(plans, plansConfig)) {
      throw new WalletCheckNotEnabledError(
        'Wallet checks are not set up for this network: endpoints.contracts.plans and plansConfig (Varnir.Plans and its config stream) are needed.',
      );
    }
  }

  /**
   * Checks a TRON wallet before you pay it: reads its recent history from
   * this host (TronGrid, keyless, paced; the scanner's signed proxy when
   * TronGrid rate-limits), pays for the check with a Varnir.Plans credit
   * hold signed by this identity's own key, and returns the report the
   * backend writes, with its Safety Score.
   *
   * Steps: validate the address (base58check) → quote → refuse if above
   * `maxPrice` → read the chain → (Deep) re-quote at the size found → refuse
   * if above `maxPrice` → sign and submit the hold (not for a free check) →
   * `POST /api/check` → the result. Nothing is charged unless the report is
   * stored; a failed check releases its hold.
   *
   * **Idempotent by `ref`.** Every error after the quote carries `err.ref`;
   * `checkWallet({address, ref: err.ref})` resumes that same check and never
   * charges twice (the ledger ignores a repeat hold for a ref, the backend
   * answers a repeat ref with the stored result).
   *
   * Errors: WalletCheckNotEnabledError, InsufficientCreditsError,
   * QuoteExpiredError, HoldRejectedError, PriceTooHighError,
   * UploadRejectedError, RateLimitedError, ChargePendingError (carries `id`
   * and the result), WalletCheckUnavailableError; each has `retry` guidance.
   * `VALIDATION` for bad options, before anything is sent. A cancelled check
   * rejects with an `AbortError` (with `ref` once quoted).
   *
   * The Safety Score is an automated indicator from public chain data, not a
   * rating or advice; show `result.disclaimer` with it.
   */
  async checkWallet(options: CheckWalletOptions): Promise<WalletCheckResult> {
    if (options?.signal?.aborted) {
      const e = new Error('The check was cancelled.');
      e.name = 'AbortError';
      throw e;
    }
    this.requirePlans();
    return runWalletCheck(this.walletCheckContext('checkWallet'), options);
  }

  /** The price of a check and its ref, without reading the chain or holding anything. Owner-signed, so it says whether the check would be free. */
  async quoteWalletCheck(options: QuoteWalletCheckOptions = {}): Promise<WalletCheckQuote> {
    return quoteWalletCheckFlow(this.walletCheckContext('quoteWalletCheck'), options);
  }

  /** "My checks", newest first, without report bodies. Page with `nextCursor`. */
  async listWalletChecks(options: {limit?: number; cursor?: string} = {}): Promise<WalletCheckPage> {
    return listWalletChecksFlow(this.walletCheckContext('listWalletChecks'), options);
  }

  /** One of this identity's checks with its report, or null when there is none (another identity's check is null too). */
  async getWalletCheck(id: string): Promise<WalletCheckResult | null> {
    return getWalletCheckFlow(this.walletCheckContext('getWalletCheck'), id);
  }

  /** Turns a check's share link on (a new link replaces the old). The token is returned once. Only verified, complete reports can be shared. */
  async shareWalletCheck(id: string): Promise<WalletCheckShare> {
    return shareWalletCheckFlow(this.walletCheckContext('shareWalletCheck'), id);
  }

  /** Turns a check's share link off. */
  async revokeWalletCheckShare(id: string): Promise<void> {
    return revokeWalletCheckShareFlow(this.walletCheckContext('revokeWalletCheckShare'), id);
  }

  /**
   * Reads a held payment by its hold id (`VarnirTransfer.hold.id`), or null
   * when that stream carries no hold. `state` is `'released'` once `until`
   * has passed, even though the ledger's own record still says held.
   */
  async getTransferHold(id: string): Promise<TransferHold | null> {
    const doc = await this.readStreamDoc(id);
    // The `hold` block on an `l1.presign` / `l2.hold` stream.
    if (!doc || !doc.hold) return null;
    return parseTransferHold(doc.hold, {id, kind: holdKindOfDoc(doc)});
  }

  /** Reads a hold for an action on it, refusing a missing or finished one with a typed error before anything is signed. */
  private async requireActiveHold(holdId: string, action: string): Promise<TransferHold> {
    const hold = await this.getTransferHold(holdId);
    if (!hold) throw new VarnirError('NOT_FOUND', `${holdId} is not a held payment on this network.`);
    if (hold.state !== 'held') {
      throw new VarnirError(
        'HOLD_NOT_ACTIVE',
        `${action}: hold ${holdId} is no longer active - it was ${hold.state === 'cancelled' ? 'cancelled' : 'released'}.`,
      );
    }
    return hold;
  }

  /**
   * Releases a held payment now, with the speed-up code from the hold email.
   * Needs the identity's OWNER key (stake 100) - an agent or treasury key is
   * refused (`HOLD_OWNER_KEY_REQUIRED`), so a stolen key without the mailbox,
   * or the mailbox without the key, can't release it.
   *
   * A wrong code is not an error: the ledger counts it, and this resolves
   * `released: false` with the attempts left. At 0 speed-up is locked and the
   * hold runs its full 24 hours (`HOLD_SPEEDUP_LOCKED` on the next try). A
   * code that is not even the right shape (16 characters, no 0/1/I/L/O) is
   * refused here with `HOLD_CODE_INVALID` and costs no attempt.
   */
  async speedUpTransfer(
    holdId: string,
    code: string,
  ): Promise<{umid: string; released: boolean; attemptsLeft: number}> {
    if (!isPlausibleHoldCode(code)) {
      throw new VarnirError(
        'HOLD_CODE_INVALID',
        'That is not a speed-up code: it is 16 letters and digits (no 0, 1, I, L or O), exactly as in the hold email. Nothing was sent, so no attempt was used.',
      );
    }
    if (!(await this.signsWithOwnerKey('speedUpTransfer'))) {
      throw new VarnirError(
        'HOLD_OWNER_KEY_REQUIRED',
        'Speeding up a held payment needs the identity\'s owner key (stake 100) as well as the code. This client signs with another key. Wait for the hold to end, or use the owner key.',
      );
    }
    const hold = await this.requireActiveHold(holdId, 'speedUpTransfer');
    if (hold.attemptsLeft <= 0) {
      throw new VarnirError(
        'HOLD_SPEEDUP_LOCKED',
        `Speed-up is locked for hold ${holdId} after too many wrong codes. It will be released at ${hold.until}, or can still be cancelled.`,
      );
    }
    // A ledger hold credits its recipient on release, so the contract needs
    // that identity as an output ($o.recipient) - read off the hold stream.
    let recipient: string | null = null;
    // Decision D3: a hold still holding the payer's tenancy fee (`tenantFee`, state "held") pays it to the payer's
    // shard on release, so the release names that shard as `$o.tenant` (Varnir.CryptoTransfer holdTenantFeeVote).
    let feeShard: string | null = null;
    let entryTenant: string | undefined;
    if (hold.kind === 'l2') {
      const doc = await this.readStreamDoc(holdId);
      const tf: any = doc && doc.tenantFee;
      if (tf && typeof tf === 'object' && tf.state === 'held' && typeof tf.shard === 'string' && /^[0-9a-f]{64}$/.test(tf.shard) && typeof tf.tenantId === 'string' && /^[0-9a-f]{64}$/.test(tf.tenantId)) feeShard = tf.shard;
      // A held payment of an invoice (`payinvoice`) is released with the
      // invoice's streams as outputs ($o.wallet, $o.invoice, $o.invoiceTenant);
      // this call does not name them, so refuse before a code attempt is spent.
      if (heldInvoiceWallet(doc)) {
        throw new VarnirError(
          'VALIDATION',
          `Hold ${holdId} is a payment of an invoice, and speedUpTransfer cannot release one. Nothing was sent, so no attempt was used. Wait for the hold to end, or cancel it with cancelHeldTransfer.`,
        );
      }
      recipient = doc && typeof doc.to === 'string' && doc.to ? doc.to : null;
      if (!recipient) throw new VarnirError('NOT_FOUND', `Hold ${holdId} does not name its recipient.`);
      // The release writes that shard: enter at its tenancy's node (a sub-tenancy enters at its parent, read from the
      // shard's copy, as the minigate's heldFeeShard does).
      if (feeShard) {
        const shardDoc: any = await this.readStreamDoc(feeShard).catch(() => null);
        const parent = shardDoc && shardDoc.copy && shardDoc.copy.parentId;
        entryTenant = typeof parent === 'string' && /^[0-9a-f]{64}$/i.test(parent) ? parent.toLowerCase() : String(tf.tenantId);
      }
    }

    const response = await this.submitHoldTx('holdrelease', 'speedUpTransfer', {
      // The code rides on `$i.owner.code`, normalised the way Varnir.Recovery
      // normalises a guardian code (the contract normalises again).
      $i: {owner: {$stream: this.identity, code: normaliseHoldCode(code)}},
      // The hold stream on `$o.hold`, `{$stream}` like void's `$o.proposal`.
      $o: recipient
        ? {hold: {$stream: holdId}, recipient: {$stream: recipient}, ...(feeShard ? {tenant: {$stream: feeShard}} : {})}
        : {hold: {$stream: holdId}},
      $r: {},
    }, entryTenant);

    // The outcome from `$responses` (the contract returns `{hold}` with the
    // new state and failedAttempts, a wrong code included); otherwise read the
    // hold back.
    const after =
      holdFromResponses(response.$responses, hold.kind) ??
      (await this.getTransferHold(holdId).catch(() => null));
    if (after && after.id === holdId) {
      if (after.state === 'released-early' || after.state === 'released') {
        this.forgetHold(holdId);
        return {umid: response.$umid, released: true, attemptsLeft: after.attemptsLeft};
      }
      return {umid: response.$umid, released: false, attemptsLeft: after.attemptsLeft};
    }
    // The read-back failed: the attempt is on the ledger either way. Report
    // it as not released and assume one attempt was used.
    return {umid: response.$umid, released: false, attemptsLeft: Math.max(0, hold.attemptsLeft - 1)};
  }

  /**
   * Cancels a held payment: the amount (and a native withdrawal's gas hold)
   * goes back to this identity's balance and nothing is sent - there is no
   * Varnir fee on a send to return. Any key of the identity that can
   * move funds may cancel (not a read-only or off-ledger key) - cancelling
   * can only ever return money to its owner. The emailed cancel link does
   * the same without a key (through a gateway).
   *
   * A held ledger payment of an invoice (`payinvoice`) reserves the invoice's
   * wallet entry; the cancel then names that wallet as `$o.wallet` (read off
   * the hold stream), which the contract requires so the reservation is
   * cleared and the invoice is payable again. Not yet proven live.
   */
  async cancelHeldTransfer(holdId: string): Promise<{umid: string}> {
    this.requireLedgerKey('cancelHeldTransfer');
    const hold = await this.requireActiveHold(holdId, 'cancelHeldTransfer');
    const invoiceWallet = hold.kind === 'l2' ? heldInvoiceWallet(await this.readStreamDoc(holdId)) : null;
    const response = await this.submitHoldTx('holdcancel', 'cancelHeldTransfer', {
      // No amount/network/token/to - a cancel carries none, like void.
      $i: {owner: {$stream: this.identity}},
      // `$o.hold`, as for holdrelease, plus `$o.wallet` for a held invoice payment. The refund goes to `$i.owner`.
      $o: invoiceWallet ? {hold: {$stream: holdId}, wallet: {$stream: invoiceWallet}} : {hold: {$stream: holdId}},
      $r: {},
    });
    this.forgetHold(holdId);
    return {umid: response.$umid};
  }

  private forgetHold(holdId: string): void {
    const umid = this.knownHoldUmids.get(holdId);
    if (umid !== undefined) this.forgetUmid(umid);
  }

  /**
   * This identity's new-recipient protection setting, off its own stream:
   * whether it is on now, a pending turn-off, and the recipients it already
   * counts as known.
   */
  async getWithdrawalHoldSetting(): Promise<WithdrawalHoldSetting> {
    const stream = VarnirClient.requireStreamDoc(
      await this.getIdentityStream(),
      `getWithdrawalHoldSetting: the stream state for '${this.identity}'`,
    );
    return readWithdrawalHoldSetting(stream);
  }

  /**
   * Turns new-recipient protection on or off, and says when that takes
   * effect. It is off until the owner turns it on. On takes effect at once,
   * with any fund-authority key (and cancels a pending turn-off). Off needs
   * the OWNER key and takes effect 24 hours later, with an email to the
   * owner - so a stolen key can't switch it off and empty the wallet in the
   * same minute. Off when it was never on is immediate: nothing to wait for.
   *
   * For payout bots that pay new recipients all the time: `await
   * client.setWithdrawalHold(false)` once, then wait for `effectiveAt`.
   */
  async setWithdrawalHold(enabled: boolean): Promise<{umid: string; effectiveAt: string}> {
    if (typeof enabled !== 'boolean') {
      throw new VarnirError('VALIDATION', 'setWithdrawalHold: `enabled` must be true or false.');
    }
    if (!enabled && !(await this.signsWithOwnerKey('setWithdrawalHold'))) {
      throw new VarnirError(
        'HOLD_OWNER_KEY_REQUIRED',
        'Turning new-recipient protection off needs the identity\'s owner key (stake 100). This client signs with another key.',
      );
    }
    const submittedAt = Date.now();
    const response = await this.submitHoldTx('holdconfig', 'setWithdrawalHold', {
      // `$i.owner.enabled` (a boolean; the contract refuses anything else).
      $i: {owner: {$stream: this.identity, enabled}},
      $r: {},
    });
    if (enabled) return {umid: response.$umid, effectiveAt: new Date(submittedAt).toISOString()};

    // The pending turn-off's time, from `$responses` (the contract returns
    // `{withdrawHold: {enabled, disableAt}, effectiveAt}`), else read back off
    // the identity stream, else estimated from the 24-hour delay.
    const fromResponses = effectiveAtFromResponses(response.$responses);
    if (fromResponses) return {umid: response.$umid, effectiveAt: fromResponses};
    const setting = await this.getWithdrawalHoldSetting().catch(() => null);
    return {
      umid: response.$umid,
      effectiveAt: setting?.disableAt ?? new Date(submittedAt + HOLD_DISABLE_DELAY_MS).toISOString(),
    };
  }

  /**
   * "This account can trade", for this identity or the one named: whether it can trade right now, and a pending
   * turn-on. With nothing stored, an account trades unless new-recipient protection is on; this applies that rule, so
   * an app never reads the protection setting for it.
   */
  async getTrading(identity: string = this.identity): Promise<TradingSetting> {
    const stream = VarnirClient.requireStreamDoc(
      await gatewayGet<Record<string, unknown>>(this.config.gateways, `/console/stream/${encodeURIComponent(identity)}`),
      `getTrading: the stream state for '${identity}'`,
    );
    return readTradingSetting(stream);
  }

  /**
   * Turns "This account can trade" on or off. Both need the OWNER key. Off applies at once: the account's open orders
   * can't fill, and it can't swap. On takes effect 24 hours later (`enableAt`), and the owner can stop it until then
   * with `setTrading(false)`; asking again while one is pending keeps the first time. Turning new-recipient protection
   * on turns trading off, and turning protection off does not turn it back on.
   */
  async setTrading(enabled: boolean): Promise<{umid: string; enabled: boolean; enableAt?: string; effectiveAt: string}> {
    if (typeof enabled !== 'boolean') {
      throw new VarnirError('VALIDATION', 'setTrading: `enabled` must be true or false.');
    }
    if (!(await this.signsWithOwnerKey('setTrading'))) {
      throw new VarnirError(
        'TRADING_OWNER_KEY_REQUIRED',
        'Turning trading on or off needs the identity\'s owner key (stake 100). This client signs with another key.',
      );
    }
    const submittedAt = Date.now();
    const response = await this.submitHoldTx('tradingconfig', 'setTrading', {
      $i: {owner: {$stream: this.identity, enabled}},
      $r: {},
    });
    const umid = response.$umid;
    const now = new Date(submittedAt).toISOString();
    if (!enabled) return {umid, enabled, effectiveAt: effectiveAtFromResponses(response.$responses) ?? now};

    // `{trading: {enabled, enableAt?}, effectiveAt}` from `$responses`, else read back off the identity stream, else the
    // 24-hour delay: an account that could already trade has no time to wait for.
    const effectiveAt = effectiveAtFromResponses(response.$responses);
    if (effectiveAt) {
      const pending = (response.$responses as {trading?: {enableAt?: unknown}}[]).some((r) => typeof r?.trading?.enableAt === 'string');
      return {umid, enabled, ...(pending ? {enableAt: effectiveAt} : {}), effectiveAt};
    }
    const setting = await this.getTrading().catch(() => null);
    if (setting?.on) return {umid, enabled, effectiveAt: now};
    const enableAt = setting?.enableAt ?? new Date(submittedAt + TRADING_ENABLE_DELAY_MS).toISOString();
    return {umid, enabled, enableAt, effectiveAt: enableAt};
  }

  /**
   * Teaches the protection the recipients this identity has already paid,
   * so paying them again isn't held. Pass the `l1.sign` stream ids of past
   * successful withdrawals, and optionally the umids of past ledger
   * transfers (`options.ledgerTransferUmids`). The ledger checks each one
   * itself - that it was this identity's, and that it succeeded - so a
   * wrong or foreign id is skipped, never trusted. Sent in batches of 20.
   *
   * `added` is how many new recipients were learned.
   */
  async learnKnownAddresses(
    signStreamIds: string[],
    options?: {ledgerTransferUmids?: string[]},
  ): Promise<{umid: string; umids: string[]; added: number}> {
    const clean = (ids: unknown, what: string): string[] => {
      if (!Array.isArray(ids)) throw new VarnirError('VALIDATION', `learnKnownAddresses: ${what} must be an array of ids.`);
      const out: string[] = [];
      for (const id of ids) {
        if (typeof id !== 'string' || !/^[0-9a-f]{64}$/i.test(id)) {
          throw new VarnirError('VALIDATION', `learnKnownAddresses: ${JSON.stringify(id)} is not a 64-character hex id.`);
        }
        const lower = id.toLowerCase();
        if (!out.includes(lower)) out.push(lower);
      }
      return out;
    };
    const signs = clean(signStreamIds, 'signStreamIds');
    const umidsIn = clean(options?.ledgerTransferUmids ?? [], 'ledgerTransferUmids');
    if (signs.length + umidsIn.length === 0) {
      throw new VarnirError('VALIDATION', 'learnKnownAddresses: pass at least one id.');
    }
    this.requireLedgerKey('learnKnownAddresses');

    const before = await this.getWithdrawalHoldSetting().catch(() => null);
    const items: {kind: 'sign' | 'umid'; id: string}[] = [
      ...signs.map((id) => ({kind: 'sign' as const, id})),
      ...umidsIn.map((id) => ({kind: 'umid' as const, id})),
    ];
    const umids: string[] = [];
    let reported = 0;
    let allReported = true;
    for (let i = 0; i < items.length; i += HOLD_LEARN_BATCH) {
      const batch = items.slice(i, i + HOLD_LEARN_BATCH);
      const batchUmids = batch.filter((b) => b.kind === 'umid').map((b) => b.id);
      const $r: Record<string, string> = {};
      // `$r.sign<N>` for l1.sign streams: the contract reads every `$r` label
      // matching /^sign\d+$/, up to 20 items together with `umids`.
      batch.filter((b) => b.kind === 'sign').forEach((b, n) => ($r[`sign${n}`] = b.id));
      const response = await this.submitHoldTx('holdlearn', 'learnKnownAddresses', {
        // Past ledger transfers named by umid on `$i.owner.umids`: the
        // contract reads each `${umid}:umid` document (the read ConfirmWithdraw
        // does) and skips any that raised a proposal or was held and not
        // released. Absent when there are none.
        $i: {owner: {$stream: this.identity, ...(batchUmids.length ? {umids: batchUmids} : {})}},
        $r,
      });
      umids.push(response.$umid);
      const added = addedFromResponses(response.$responses);
      if (added === null) allReported = false;
      else reported += added;
    }
    let added = reported;
    if (!allReported) {
      const after = await this.getWithdrawalHoldSetting().catch(() => null);
      added = before && after ? Math.max(0, after.known.length - before.known.length) : reported;
    }
    return {umid: umids[umids.length - 1]!, umids, added};
  }

  // ── Social recovery (Varnir.Recovery, guardian identities) ──────────────
  // The contract (Varnir.Recovery) is the source of truth; recovery.ts builds every input,
  // byte-identical to Varnir's live testnet recovery drill. Every request goes straight to
  // the ledger nodes and every read comes from them, so recovery keeps working without Varnir's gateways.

  /**
   * The contract id for Varnir.Recovery, or a clear error naming what to set.
   * See `VarnirContractIds.recovery` for why it can legitimately be unset.
   */
  private requireRecoveryContract(action: string): string {
    const id = this.config.contracts.recovery;
    if (!id) {
      throw new Error(
        `${action} needs the Varnir.Recovery contract id, which this network's config does not carry. ` +
          `Pass it as endpoints.contracts.recovery when constructing the client.`,
      );
    }
    return id;
  }

  /**
   * Signs a Varnir.Recovery transaction with this client's key, keyed by this identity, and sends it to the ledger
   * nodes as `{$tx, $sigs}`. `$expire` is stamped before signing (expiry.ts) in the field order the drill sends.
   */
  private async sendRecoveryTx(action: string, entry: string, i: Record<string, unknown>, o?: Record<string, unknown>): Promise<string> {
    const $tx = recoveryTxBody(contractRef(this.requireRecoveryContract(action)), this.config.namespace, entry, i, o, Date.now() + LEDGER_TX_TTL_MS);
    const tx = {$tx, $sigs: {[this.identity]: signPayload($tx, this.requireLedgerKey(action))}};
    const response = await sendToAnyNode(this.config.ledgerNodes, tx);
    if (!response.$umid) {
      throw new Error(`The ledger accepted the ${action} but returned no transaction id to track it by.`);
    }
    return response.$umid;
  }

  /**
   * Agreeing ledger nodes a recovery read needs: at least 2, as invoice reads off testnet (ledger-invoices.ts
   * invoiceQuorum), but with no testnet exception (testnet has four nodes), and never the gateway fallback. Only
   * `allowSingleNodeRecoveryReads` (a private dev/test ledger) lowers it to `nodeReadQuorum`.
   *
   * What it covers: the epoch a guardian signs, the record fields it signs, the owner's config version and setupUmid,
   * the acknowledgements behind isRecoveryProtected, the active recovery and the bond in force. One lying node cannot
   * set any of them alone: with 2 agreeing nodes it takes two. A statement signed for a LATER epoch than the record's
   * (a lie about the withdraw count) would be accepted once the guardian's withdraws reach it (contract runApprove), so
   * this read is what keeps a guardian from signing one by mistake.
   */
  private recoveryQuorum(): number {
    return this.allowSingleNodeRecoveryReads ? this.nodeReadQuorum : Math.max(this.nodeReadQuorum, 2);
  }

  /**
   * One stream's state from `recoveryQuorum` agreeing ledger nodes, or null when they agree it does not exist. Throws a
   * retryable VarnirError NODE_UNREACHABLE when the nodes cannot be read or do not agree (nothing has been signed or
   * sent), and VALIDATION when fewer nodes are configured than the agreement needs.
   */
  private async readRecoveryStream(action: string, id: string): Promise<Record<string, unknown> | null> {
    const need = this.recoveryQuorum();
    const have = this.config.ledgerNodes.length;
    if (have < need) {
      throw new VarnirError(
        'VALIDATION',
        `${action}: give at least ${need} ledger nodes (recovery reads need ${need} agreeing nodes; allowSingleNodeRecoveryReads: true is only for a private dev/test ledger). Got ${have}.`,
      );
    }
    const r = (await readStreamsFromNodes(this.config.ledgerNodes, [id], {quorum: need})).get(id)!;
    if (r.ok) return r.doc;
    throw new VarnirError('NODE_UNREACHABLE', `${action} could not read ${id} from ${need} agreeing ledger nodes, so nothing was sent: ${r.reason}`);
  }

  /** A recovery record of the current contract, or null for anything else (a missing stream, an emailed-code record, no target). */
  private static asRecoveryRecord(id: string, doc: Record<string, unknown> | null): RecoveryRecord | null {
    if (!doc || doc.scheme !== RECOVERY_SCHEME || typeof doc.target !== 'string' || doc.target === '' || !Array.isArray(doc.guardians)) return null;
    const {_id, _rev, ...state} = doc;
    void _id;
    void _rev;
    return {...state, id} as unknown as RecoveryRecord;
  }

  /** The record `action` acts on, read from the ledger nodes: NOT_FOUND when it is not one, NODE_UNREACHABLE when the read failed. */
  private async requireRecoveryRecord(action: string, recordId: string): Promise<RecoveryRecord> {
    const record = VarnirClient.asRecoveryRecord(recordId, await this.readRecoveryStream(action, recordId));
    if (!record) throw new VarnirError('NOT_FOUND', `${action}: ${recordId} is not a guardian-key recovery record on the ledger.`);
    return record;
  }

  /**
   * Turns social recovery on for this identity, at once: 3 to 10 guardian identity ids and a threshold from 2 to the
   * guardian count minus 1. Signed with this identity's owner key. Refused by the contract when recovery is already
   * set up (use `updateRecovery`) or a recovery is active. Each guardian should then acknowledge
   * (`acknowledgeGuardian`); a wallet shows the identity as protected only once `threshold` of them have
   * (`isRecoveryProtected`).
   */
  async setupRecovery(options: {guardians: string[]; threshold: number}): Promise<string> {
    return this.sendRecoveryTx('setupRecovery', 'setup', recoverySetupInput(this.identity, options));
  }

  /**
   * Stages a new guardian set, applied 48 hours later (`RecoveryConfig.pending`), or drops a staged change with
   * `{revert: true}`. The new version needs fresh acknowledgements. Refused while a recovery is active; a recovery
   * already started keeps the guardians it started with.
   */
  async updateRecovery(options: {guardians: string[]; threshold: number} | {revert: true}): Promise<string> {
    return this.sendRecoveryTx('updateRecovery', 'update', recoveryUpdateInput(this.identity, options));
  }

  /** Stages turning recovery off, applied 48 hours later. Refused while a recovery is active. */
  async disableRecovery(): Promise<string> {
    return this.sendRecoveryTx('disableRecovery', 'disable', recoveryDisableInput(this.identity));
  }

  /**
   * The owner's veto: cancels this identity's active recovery at any point while it is open, during the 48-hour wait
   * too. The bond is burnt. Needs this identity's single live owner key.
   */
  async cancelRecovery(recordId: string): Promise<string> {
    const c = recoveryCancelInput(this.identity, recordId);
    return this.sendRecoveryTx('cancelRecovery', 'cancel', c.i, c.o);
  }

  /**
   * As a guardian of `owner`: "I agree to guard this identity at its current guardian list". Reads the owner's
   * configuration in force from the ledger and signs its version and the umid of the setup or update that made it.
   * Needs this identity's single owner key. NOT_FOUND when `owner` has no guardian configuration, VALIDATION when
   * this identity is not one of its guardians.
   */
  async acknowledgeGuardian(owner: string, expected?: {version: number; setupUmid: string}): Promise<string> {
    const doc = await this.readRecoveryStream('acknowledgeGuardian', owner);
    const config = effectiveRecoveryConfig((doc?.recovery as RecoveryConfig | undefined) ?? null, Date.now());
    if (!isRecoveryConfigured(config) || typeof config.setupUmid !== 'string') {
      throw new VarnirError('NOT_FOUND', `acknowledgeGuardian: ${owner} has no guardian configuration on the ledger.`);
    }
    if (!config.guardians.includes(this.identity)) {
      throw new VarnirError('VALIDATION', `acknowledgeGuardian: ${this.identity} is not a guardian of ${owner}.`);
    }
    // `expected`: the version a person was shown (a wallet's review read). The statement is signed from THIS read, so
    // a list that changed since the review is refused rather than acknowledged unseen.
    if (expected && (expected.version !== config.version || expected.setupUmid !== config.setupUmid)) {
      throw new VarnirError(
        'VALIDATION',
        `acknowledgeGuardian: ${owner}'s guardian list changed since it was shown (now version ${config.version}); nothing was sent. Review it again.`,
      );
    }
    const a = recoveryAcknowledgeInput(this.identity, owner, config.version, config.setupUmid);
    return this.sendRecoveryTx('acknowledgeGuardian', 'acknowledge', a.i, a.o);
  }

  /**
   * The bond in force (credits) from Varnir.Recovery's contract data, read from every configured ledger node: the
   * answer MORE THAN HALF of them give (an amount, or "none set"). null means more than half agree no amount is set
   * (recovery not open on this network). When no answer has that majority (nodes unreachable or disagreeing) it
   * throws a retryable VarnirError NODE_UNREACHABLE; one node's answer is never enough on its own.
   */
  async getRecoveryBond(): Promise<number | null> {
    const dataId = `${this.requireRecoveryContract('getRecoveryBond')}:data`;
    const body = JSON.stringify({$streams: [dataId]});
    const nodes = this.config.ledgerNodes;
    const replies = await Promise.all(nodes.map((node) => askNode(node, body, DEFAULT_NODE_READ_TIMEOUT_MS).catch((): string => 'error')));
    const votes = new Map<number | null, number>();
    for (const reply of replies) {
      if (typeof reply === 'string') continue;
      const doc = reply.find((d) => !!d && typeof d === 'object' && (d as {_id?: unknown})._id === dataId) as {data?: {bondCredits?: unknown}} | undefined;
      const n = doc?.data?.bondCredits;
      const answer = Number.isInteger(n) ? (n as number) : null;
      votes.set(answer, (votes.get(answer) ?? 0) + 1);
    }
    for (const [answer, count] of votes) if (count * 2 > nodes.length) return answer;
    throw new VarnirError('NODE_UNREACHABLE', `getRecoveryBond: no answer from more than half of the ${nodes.length} ledger nodes (${JSON.stringify([...votes])}).`);
  }

  /**
   * As the PAYER (this identity, a hub identity holding the credits): holds the bond for a recovery of `target` by
   * the key `newPublicKey` (the recovery's new public key; the hold is bound to its hash). `credits` defaults to the
   * bond in force (`getRecoveryBond`). The hold lasts one hour; `startRecovery` naming this payer takes it. The
   * whole bond is lost if the owner cancels or the recovery expires; 90% comes back to the recovered account if it
   * completes. Needs this identity's single owner key.
   */
  async bondRecovery(options: {newPublicKey: string; target: string; credits?: number}): Promise<string> {
    let credits = options.credits;
    if (credits === undefined) {
      const inForce = await this.getRecoveryBond();
      if (inForce === null) throw new VarnirError('NOT_FOUND', 'bondRecovery: no recovery bond amount is set on this network, so nothing was sent.');
      credits = inForce;
    }
    const {publicKey} = onWirePublicKey(options.newPublicKey);
    return this.sendRecoveryTx('bondRecovery', 'bond', recoveryBondInput(this.identity, publicKey, options.target, credits, Date.now()));
  }

  /** As the payer: gives an untaken bond hold back to this identity's credits. */
  async releaseRecoveryBond(): Promise<string> {
    return this.sendRecoveryTx('releaseRecoveryBond', 'releaseBond', recoveryReleaseBondInput(this.identity));
  }

  /**
   * The `recovery` block on an identity's state, as stored (`effectiveRecoveryConfig` applies a due staged change),
   * read from `recoveryQuorum` agreeing ledger nodes. Defaults to this client's own identity. null means the nodes
   * agree there is none (or no such identity). A read that failed or on which the nodes disagree THROWS a retryable
   * VarnirError NODE_UNREACHABLE: "could not read" is never reported as "no recovery", so an owner cannot miss an
   * active recovery.
   */
  async getRecoveryConfig(identity?: string): Promise<RecoveryConfig | null> {
    const doc = await this.readRecoveryStream('getRecoveryConfig', identity ?? this.identity);
    const recovery = doc?.recovery;
    return recovery && typeof recovery === 'object' ? (recovery as RecoveryConfig) : null;
  }

  /**
   * The recovery record id and the new identity id a given public key would
   * get, computed locally - no transaction, no network call. Mirrors
   * `runStart`'s own `newActivityStream("recovery", publicKey)` and
   * `this.sha256(publicKey + "identity")` exactly, the same way
   * `computeIdentity` mirrors onboard's stream naming.
   */
  static recoveryIds(publicKeyHex: string): {recordId: string; newIdentity: string} {
    const {publicKey} = onWirePublicKey(publicKeyHex);
    return {
      recordId: bytesToHex(sha256(utf8ToBytes(publicKey + RECOVERY_RECORD_STREAM_NAME))),
      newIdentity: bytesToHex(sha256(utf8ToBytes(publicKey + IDENTITY_STREAM_NAME))),
    };
  }

  /**
   * Starts a recovery of `target` with a brand-new key (`privateKeyHex`), self-signed (`$selfsign`), taking the bond
   * the `payer` identity holds for this key (`bondRecovery`, first). Never onboard the recovery key: the contract
   * refuses a key that already has an identity. Returns a client whose identity IS the record, the one
   * `finalizeRecovery` and `expireRecovery` are called from.
   *
   * `carryKeys` names non-owner keys of `target` (their `hash`, from `listLedgerKeys`) to keep on the recovered
   * identity; every co-sign (stake-80) key and the treasury key must be included.
   */
  static async startRecovery(options: {
    network?: VarnirNetwork;
    endpoints?: EndpointOverrides;
    privateKeyHex: string;
    target: string;
    payer: string;
    carryKeys?: string[];
  }): Promise<{client: VarnirClient; recordId: string; newIdentity: string; umid: string}> {
    const network = options.network ?? 'testnet';
    const config = resolveNetwork(network, options.endpoints);
    const {type, publicKey} = onWirePublicKey(publicKeyForPrivateKey(options.privateKeyHex));
    const {recordId, newIdentity} = VarnirClient.recoveryIds(publicKey);

    const contractId = config.contracts.recovery;
    if (!contractId) {
      throw new Error(
        "startRecovery needs the Varnir.Recovery contract id, which this network's config does not carry. " +
          'Pass it as endpoints.contracts.recovery when constructing the client.',
      );
    }
    const s = recoveryStartInput(publicKey, type, options.target, options.payer, options.carryKeys ?? []);
    const $tx = recoveryTxBody(contractRef(contractId), config.namespace, 'start', s.i, s.o, Date.now() + LEDGER_TX_TTL_MS);
    // Nothing on the ledger vouches for this key yet, so the transaction carries the public key inline and signs for
    // itself, as onboard does.
    const response = await sendToAnyNode(config.ledgerNodes, {$selfsign: true, $tx, $sigs: {otk: signPayload($tx, options.privateKeyHex)}});
    if (!response.$umid) throw new Error('The ledger accepted the recovery start but returned no transaction id to track it by.');

    const client = new VarnirClient({
      network,
      privateKeyHex: options.privateKeyHex,
      identity: recordId,
      endpoints: options.endpoints,
    });
    return {client, recordId, newIdentity, umid: response.$umid};
  }

  /**
   * As a guardian (this identity): approves recovery `recordId`. Reads the record from the ledger and signs a
   * statement naming the record, the hash of its new key, the target, the carried keys and this guardian's epoch
   * (its withdraw count on the record); the statement expires 50 minutes after signing. Only approve after checking
   * the new key's fingerprint with the person by phone or in person. Needs this identity's single owner key.
   */
  async approveRecovery(recordId: string): Promise<string> {
    const record = await this.requireRecoveryRecord('approveRecovery', recordId);
    if (!record.guardians.includes(this.identity)) {
      throw new VarnirError('VALIDATION', `approveRecovery: ${this.identity} is not a guardian of recovery ${recordId}.`);
    }
    const a = recoveryApproveInput({
      guardian: this.identity,
      record: recordId,
      newPublicKey: record.newKey.public,
      target: record.target,
      carryKeys: record.carryKeys ?? [],
      epoch: recoveryEpochOf(record, this.identity),
      now: Date.now(),
    });
    return this.sendRecoveryTx('approveRecovery', 'approve', a.i, a.o);
  }

  /**
   * Completes the recovery once the 48-hour wait (`RecoveryRecord.finalAt`) has passed: the account moves to the new
   * identity derived from the new key, which also gets 90% of the bond, and the old identity is tombstoned. Called
   * on the client `startRecovery` returned (or one built with `identity` set to the record id and the same key).
   * Work then continues from `newIdentity`, not from this client.
   */
  async finalizeRecovery(): Promise<string> {
    const record = await this.requireOwnRecovery('finalizeRecovery');
    const f = recoveryFinalizeInput(this.identity, record.target);
    return this.sendRecoveryTx('finalizeRecovery', 'finalize', f.i, f.o);
  }

  /** Closes this recovery as expired once its 7-day session has passed without enough approvals. The bond is burnt. Called on the session client. */
  async expireRecovery(): Promise<string> {
    const record = await this.requireOwnRecovery('expireRecovery');
    const e = recoveryExpireInput(this.identity, record.target);
    return this.sendRecoveryTx('expireRecovery', 'expire', e.i, e.o);
  }

  /**
   * A recovery record from `recoveryQuorum` agreeing ledger nodes. null means the nodes agree `recordId` is not a
   * guardian-key recovery record. A read that failed or on which the nodes disagree THROWS a retryable VarnirError
   * NODE_UNREACHABLE, never null. Defaults to this client's own identity, the record id for a client built by
   * `startRecovery`.
   */
  async getRecovery(recordId?: string): Promise<RecoveryRecord | null> {
    const id = recordId ?? this.identity;
    return VarnirClient.asRecoveryRecord(id, await this.readRecoveryStream('getRecovery', id));
  }

  /** The record this session client acts on (finalize, expire): NOT_FOUND when missing, NODE_UNREACHABLE when the read failed. */
  private async requireOwnRecovery(action: string): Promise<RecoveryRecord> {
    const record = VarnirClient.asRecoveryRecord(this.identity, await this.readRecoveryStream(action, this.identity));
    if (!record) {
      throw new VarnirError('NOT_FOUND', `No recovery record found for ${this.identity} - was this client built from startRecovery?`);
    }
    return record;
  }
}

/** holdlearn's `returnToRemote` - an `{added: n}` object among `$responses`. Null when absent. */
function addedFromResponses(responses: unknown): number | null {
  if (!Array.isArray(responses)) return null;
  for (const r of responses) {
    if (r && typeof r === 'object' && typeof (r as {added?: unknown}).added === 'number') return (r as {added: number}).added;
  }
  return null;
}

/** When a setting applies, from `returnToRemote`: holdconfig's `{withdrawHold: {enabled, disableAt?}, effectiveAt}` or tradingconfig's `{trading, effectiveAt}`. Null when absent. */
function effectiveAtFromResponses(responses: unknown): string | null {
  if (!Array.isArray(responses)) return null;
  for (const r of responses) {
    if (!r || typeof r !== 'object') continue;
    const record = r as {effectiveAt?: unknown; withdrawHold?: {disableAt?: unknown}};
    const value = record.effectiveAt ?? record.withdrawHold?.disableAt;
    if (typeof value === 'string' && !Number.isNaN(Date.parse(value))) return value;
  }
  return null;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function identityExistsOn(config: VarnirNetworkConfig, identity: string): Promise<boolean> {
  try {
    const body = await gatewayGet<{exists?: boolean}>(
      config.gateways,
      `/identity/${encodeURIComponent(identity)}/exists`,
    );
    return body.exists === true;
  } catch {
    return false;
  }
}

function toWallet(id: string, address: string, chain: VarnirChainInput, keyMethod: KeyMethod): VarnirWallet {
  return {id, address, chain, symbol: chainConfig(chain).nativeSymbol, keyMethod};
}

/**
 * A wallet row's network as a known chain, or null. The index can carry a
 * network this SDK build doesn't know about (a chain added to the pool
 * before an SDK release catches up) - dropping those from a list is the
 * right answer, since nothing else here could act on one anyway.
 */
function knownChain(network: string): VarnirChainInput | null {
  const candidate = network.toLowerCase();
  return candidate in VARNIR_CHAINS ? (candidate as VarnirChainInput) : null;
}

/**
 * The chain a send() runs on: `options.chain`, else `options.wallet.chain`.
 * Exactly one is required; both given must agree.
 */
function sendChain(options: SendOptions): VarnirChainInput {
  if (!options.chain && !options.wallet) {
    throw new VarnirError('VALIDATION', 'send() needs a chain: pass `chain` (or, for backwards compatibility, `wallet`).');
  }
  if (options.chain && options.wallet && chainAlias(options.chain) !== chainAlias(options.wallet.chain)) {
    throw new VarnirError(
      'VALIDATION',
      `send() was given chain '${options.chain}' but wallet ${options.wallet.id} is on '${options.wallet.chain}'; pass only one.`,
    );
  }
  return (options.chain ?? options.wallet!.chain) as VarnirChainInput;
}

/**
 * A chain input (alias OR ledger code) resolved to its ALIAS spelling
 * ('sep', 'niles', 'tbnb') - the network code minigate's own read-only routes
 * (e.g. `/pull-verify/{network}/{txHash}`) expect, as opposed to the
 * ledger's own spelling `chainConfig(...).ledgerCode` uses. Throws VALIDATION
 * rather than returning null, matching `chainConfig`'s own behaviour on an
 * unknown chain.
 */
function chainAlias(chain: VarnirChainInput | VarnirLedgerCode): VarnirChainInput {
  const direct = knownChain(chain);
  if (direct) return direct;
  const viaLedgerCode = chainFromLedgerCode(chain);
  if (viaLedgerCode) return viaLedgerCode;
  throw new VarnirError(
    'VALIDATION',
    `Unknown chain '${chain}'. Known chains: ${Object.keys(VARNIR_CHAINS).join(', ')}.`,
  );
}

/** Maps `GET /api/users/:id/invoices`'s raw JSON row to the SDK's own camelCase shape. */
function toInvoiceRecord(row: InvoiceListRow): VarnirInvoiceRecord {
  return {
    id: row.id,
    owner: row.owner,
    walletIds: row.wallet_ids ? row.wallet_ids.split(',').filter(Boolean) : [row.wallet_id],
    address: row.address,
    name: row.name,
    description: row.description,
    reference: row.reference,
    amount: row.amount,
    currency: row.currency,
    callbackUrl: row.callback_url,
    createdAt: row.created_at,
    paid: row.paid,
  };
}

/**
 * Which wallet should make a send, given what each one actually holds on
 * L1 and what the send needs (amount plus a gas reserve). Returns null when
 * no single wallet can cover it - the case consolidation exists for.
 *
 * Pure and exported so the choice can be previewed without sending, and so
 * the branch behaviour is testable without a network. `VarnirClient.send`
 * is the normal way in.
 *
 * Two rules worth stating, because both are deliberate:
 *
 * - A wallet whose balance could not be read (`raw: null`) is never chosen
 *   as a substitute, but also never rules out the wallet that was asked
 *   for. "We could not read it" is not evidence of emptiness, so an
 *   unreadable named wallet is still used - the caller picked it, and a
 *   provider outage should not silently move their money to a different
 *   address.
 * - Among wallets that do cover it, the best-funded wins rather than the
 *   first. The gas reserve is a heuristic, and the wallet with the most
 *   spare room is the one likeliest to survive that heuristic being a
 *   little wrong.
 */
export function chooseWalletForSend(
  balances: readonly VarnirWalletL1Balance[],
  requestedWalletId: string,
  needed: bigint,
): VarnirWalletL1Balance | null {
  const covers = (b: VarnirWalletL1Balance) => b.raw !== null && BigInt(b.raw) >= needed;

  const named = balances.find((b) => b.wallet.id === requestedWalletId);
  if (!named) return null;
  if (named.raw === null || covers(named)) return named;

  let best: VarnirWalletL1Balance | null = null;
  for (const candidate of balances) {
    if (candidate.wallet.id === requestedWalletId || !covers(candidate)) continue;
    if (best === null || BigInt(candidate.raw as string) > BigInt(best.raw as string)) {
      best = candidate;
    }
  }
  return best;
}
