/**
 * The high-level SDK - what an integration should reach for first. Every
 * low-level primitive it is built from stays exported below, for anything
 * it doesn't cover. See varnir-client.ts's own doc comment.
 */
export {
  VarnirClient,
  publicKeyForPrivateKey,
  normaliseTokenAddress,
  isIdentityId,
} from './varnir-client.js';
// The permission names without the client (api-key-permissions.ts).
export {API_KEY_PERMISSIONS} from './api-key-permissions.js';
export type {ApiKeyPermission} from './api-key-permissions.js';
// The payout speeds without the client (payout-speeds.ts).
export {PAYOUT_SPEEDS, BITCOIN_DEFAULT_PAYOUT_SPEED} from './payout-speeds.js';
export type {PayoutSpeed} from './payout-speeds.js';
/** `$expire` on every ledger transaction, stamped before signing (expiry.ts). Import these rather than restating the window. */
export {LEDGER_TX_TTL_MS, stampExpiry, ensureExpiry} from './expiry.js';
/** `$tx.$data` on an entry that writes its contract's data (Activeledger 5.13.0, build 51300; contract-data.ts). */
export {CONTRACT_DATA_FLAG, CONTRACT_DATA_WRITERS, writesContractData, declareContractData} from './contract-data.js';
export type {ContractDataWriter} from './contract-data.js';
export type {
  VarnirClientOptions,
  OnboardOptions,
  AddKeyOptions,
  KeyRole,
  GetWalletOptions,
  WalletMemberOf,
  SendOptions,
  CreateInvoiceOptions,
  CreateScannerInvoiceOptions,
  RegisterInvoiceOptions,
  CreateInvoiceNewWallets,
  SwapLeg,
  SwapOptions,
  SwapTx,
  OrderLeg,
  CreateOrderOptions,
  SignedOrder,
  AwaitingApprovalOrder,
  PlacedOrder,
  OrderBookEntry,
  MarketOrderResult,
  VarnirWallet,
  VarnirToken,
  VarnirBalance,
  VarnirTransfer,
  VarnirWalletL1Balance,
  TransferProposal,
  TransferHold,
  TransferHoldState,
  WithdrawalHoldSetting,
  PendingApproval,
  VarnirInvoice,
  VarnirInvoiceCancel,
  VarnirInvoicePayment,
  PayInvoiceOptions,
  QuotePayInvoiceOptions,
  VarnirInvoicePayQuote,
  VarnirInvoiceRecord,
  VarnirWebhookSettings,
  KeyMethod,
  KeyPairHex,
  VarnirDepositStatus,
  VarnirLedgerKey,
  SpendPolicy,
  AssetRule,
  KeyScope,
  KeyScopes,
  KeyRestrictions,
} from './varnir-client.js';
// Social recovery with guardian identities (Varnir.Recovery; recovery.ts): the inputs, statements and refusal reasons
// the VarnirClient recovery methods use, for wallets that show or check them.
export {
  RECOVERY_SCHEME,
  RECOVERY_DOMAINS,
  RECOVERY_MIN_GUARDIANS,
  RECOVERY_MAX_GUARDIANS,
  RECOVERY_MIN_THRESHOLD,
  RECOVERY_STATEMENT_WINDOW_MS,
  RECOVERY_STATEMENT_TTL_MS,
  RECOVERY_BOND_HOLD_MS,
  RECOVERY_WAIT_MS,
  RECOVERY_BOND_REFUND_PERCENT,
  RECOVERY_BOND_MIN_CREDITS,
  RECOVERY_BOND_MAX_CREDITS,
  RECOVERY_REFUSALS,
  recoveryRefusal,
  recoverySha256,
  recoveryCarryKeysHash,
  recoverySetupInput,
  recoveryUpdateInput,
  recoveryDisableInput,
  recoveryAcknowledgeInput,
  recoveryBondInput,
  recoveryReleaseBondInput,
  recoveryStartInput,
  recoveryApproveInput,
  recoveryCancelInput,
  recoveryFinalizeInput,
  recoveryExpireInput,
  recoveryTxBody,
  isRecoveryConfigured,
  effectiveRecoveryConfig,
  acknowledgedGuardians,
  isRecoveryProtected,
  recoveryEpochOf,
  recoveryBondSplit,
} from './recovery.js';
export type {RecoveryConfig, RecoveryRecord, RecoveryApproval, RecoveryApproveArgs, RecoveryRefusalKind} from './recovery.js';
// The owner's derived "needs you" list (notifications.ts; the notification-area design phase 1).
export {
  collectNotifications,
  recoveryNotifications,
  approvalNotification,
  holdNotifications,
  planNotifications,
  protectionOffNotifications,
  tradingNotifications,
  alertSettingsNotifications,
  noticeNotifications,
  sortNotifications,
  APPLIED_CHANGE_SHOWN_MS,
  PLAN_REMINDER_LEAD_MS,
  PLAN_LAPSE_SHOWN_MS,
} from './notifications.js';
export type {
  NotificationItem,
  NotificationKind,
  NotificationList,
  NotificationReaders,
  NotificationSource,
  NotificationTier,
  NotificationFactValue,
  ListNotificationsOptions,
  AlertSettingsState,
  StoredNotice,
  HeldPayment,
  PendingTreasurySummary,
  ProposalState,
} from './notifications.js';
// Approved exchange orders (treasury trading design 5.14).
export type {OrderProposal, PendingOrderApproval, ProposedOrder} from './order-proposals.js';
export {orderNeedsApproval, heldByPartition} from './order-proposals.js';
export {
  VARNIR_NETWORKS,
  VARNIR_CHAINS,
  VarnirChain,
  chainConfig,
  contractRef,
  chainFromLedgerCode,
  toCanonical,
  toLedgerCode,
  resolveNetwork,
  toRawAmount,
  fromRawAmount,
  NETWORK_REGISTRY,
  networkFacts,
  tryNetworkFacts,
  evmNetworks,
  enabledNetworks,
  registryJson,
  coingeckoId,
  parseSimplePrice,
  simplePriceQuery,
  COINGECKO_SIMPLE_PRICE_URL,
  rpcUrlProblem,
  depositMinimum,
  isBelowDepositMinimum,
  wholeToRaw,
  rollupDeposit,
} from './networks.js';
export type {
  VarnirNetwork,
  VarnirChainInput,
  VarnirLedgerCode,
  VarnirNetworkConfig,
  VarnirChainConfig,
  VarnirContractIds,
  EndpointOverrides,
  NetworkFacts,
  NetworkFamily,
  Finality,
  GasModel,
  SpeedWeights,
  DepositMinimum,
} from './networks.js';

export {ChainClient} from './client.js';
export type {ChainClientOptions} from './client.js';
export {signPayloadBase64, verifyPayloadBase64, buildApiKeyAuthHeaders} from './manual-sign.js';
export {
  generateKeyPair,
  deriveKeyPairFromPhrase,

  signPayload,
  verifyPayload,
} from './pq-keys.js';
// The key types and key-string helpers without cryptography (key-type.ts): importing them does not load the signers.
export {keyTypeOf, onWirePublicKey, samePublicKey, POST_QUANTUM_KEY_TYPES, DEFAULT_KEY_TYPE} from './key-type.js';
export type {VarnirKeyType} from './key-type.js';
export {SIGNED_MESSAGE_PREFIX, MAX_SIGNED_MESSAGE_BYTES, signedMessageText, signedMessageProblem} from './signed-message-text.js';
export {signMessage, verifyMessage} from './signed-message.js';
export {
  MARKETS_ACCESS_JOIN_PREFIX,
  MARKETS_ACCESS_LEAVE_PREFIX,
  MARKETS_OPERATOR_NAME,
  marketsAccessMessage,
} from './markets-access-message.js';
export type {MarketsAccessFields} from './markets-access-message.js';
// Prediction markets: `client.markets` (markets.ts) and the pure rules it is built on (markets-rules.ts).
export {VarnirMarkets, readVarnirMarket} from './markets.js';
export type {
  MarketsContext,
  VarnirMarket,
  MarketVote,
  MarketList,
  MarketBookEntry,
  MarketDepth,
  MarketDepthLevel,
  MarketPosition,
  MarketEligibility,
  MarketOrderStatus,
  MarketOrderOptions,
  SignedMarketOrder,
  PlacedMarketOrder,
  MarketsAccessOptions,
} from './markets.js';
export {
  MARKET_NET,
  MARKET_PRICE_TICK,
  MARKET_SHARE_STEP,
  MARKET_ORDER_EXPIRE_GRACE_MS,
  MARKET_OUTCOMES,
  MARKETS_MODES,
  marketsDirectoryId,
  marketEligibilityKey,
  marketFinality,
  marketTermsFrom,
  buildMarketOrder,
  checkMarketOrder,
  marketOrderHash,
  readMarketOrder,
  marketFillFeeBps,
  marketTradeBlock,
  marketPartyRefusal,
} from './markets-rules.js';
export type {MarketOutcome, MarketFinality, MarketFinalityState, MarketFinalityPhase, MarketTerms, MarketOrder, MarketOrderLeg, BuildMarketOrderInput} from './markets-rules.js';
export {membershipMasterOf} from './tenant-membership.js';
export {MinigateTransport} from './minigate-transport.js';
export {sendToAnyNode, LedgerRejection} from './send-to-any-node.js';
export type {LedgerResponse, NodeAddress} from './send-to-any-node.js';
export {sendToStreamNode, sharedStreamOf, tenantEntryLabel, entryNodeOrder, isLockRefusal, lockRetryDelayMs} from './entry-node.js';
export type {StreamSendOptions} from './entry-node.js';
// Stream reads straight from the ledger nodes, accepted on a quorum (node-read.ts).
export {readStreamsFromNodes, canonicalJson as nodeReadCanonicalJson, DEFAULT_NODE_READ_QUORUM, DEFAULT_NODE_READ_TIMEOUT_MS} from './node-read.js';
export type {NodeReadOptions, NodeReadResult} from './node-read.js';
// Whether tag-free tenancy fees are on, from a majority of the ledger nodes (tag-free-switch.ts; VarnirClient.readTagFreeFeesOn).
export {readTagFreeFeesOnFromNodes, clearTagFreeSwitchCache, TAG_FREE_SWITCH_CACHE_MS, TAG_FREE_SWITCH_FAILED_CACHE_MS, TAG_FREE_SWITCH_TIMEOUT_MS} from './tag-free-switch.js';
// Tenant tagging (tenant-tag.ts). Exported under a `tenant` prefix: names like quoteFee or shardIndex are too
// generic for the package root. The tenant gateway imports these and re-exports them under its own short names.
export {
  shardIndex as tenantShardIndex,
  shardStreamId as tenantShardStreamId,
  shardIndexFor as tenantShardIndexFor,
  allShardIndexes as tenantAllShardIndexes,
  shardsSynced as tenantShardsSynced,
  quoteFee as tenantQuoteFee,
  adjustedBase as tenantAdjustedBase,
  quoteSplit as tenantQuoteSplit,
  quoteDepositFee as tenantQuoteDepositFee,
  depositFeeCharged as tenantDepositFeeCharged,
  parseDepositFeeRule as tenantParseDepositFeeRule,
  DEPOSIT_FEE_BPS_MAX as TENANT_DEPOSIT_FEE_BPS_MAX,
  DEPOSIT_FEE_CEILING_DEFAULT as TENANT_DEPOSIT_FEE_CEILING_DEFAULT,
  signingMode as tenantSigningMode,
  tenantMemberHash,
  membershipProblem as tenantMembershipProblem,
  buildMembershipTransfer as buildTenantMembershipTransfer,
  membershipTenancyId as tenantMembershipTenancyId,
  identityTenancy as tenantOfIdentity,
  SWITCH_OFF_TAG_REFUSALS as TENANT_SWITCH_OFF_TAG_REFUSALS,
  isSwitchOffTagRefusal as tenantIsSwitchOffTagRefusal,
  proposalEscrowShard as tenantProposalEscrowShard,
  feeBoundShape as tenantFeeBoundShape,
  quoteMemberFee as tenantQuoteMemberFee,
  buildMemberWithdrawal as buildTenantMemberWithdrawal,
  RESERVED_BASE as TENANT_RESERVED_BASE,
  PRIORITY_SHARDS_MAX as TENANT_PRIORITY_SHARDS_MAX,
  COPY_EPOCH as TENANT_COPY_EPOCH,
  COPY_LEASE_MARGIN_MS as TENANT_COPY_LEASE_MARGIN_MS,
} from './tenant-tag.js';
export type {
  MembershipTransferInput as TenantMembershipTransferInput,
  MembershipTransfer as TenantMembershipTransfer,
  MemberWithdrawalInput as TenantMemberWithdrawalInput,
  MemberWithdrawal as TenantMemberWithdrawal,
  TenantFeeQuote,
} from './tenant-tag.js';
export {VarnirError, classifyRejectionMessage, parseRepeatRefusal, parseHeldUntil} from './errors.js';
// Wallet check (VarnirClient.checkWallet and companions): errors, the
// disclaimer, the ref and size helpers, and the chain reader on its own.
export {
  WalletCheckError,
  WalletCheckNotEnabledError,
  InsufficientCreditsError,
  QuoteExpiredError,
  HoldRejectedError,
  PriceTooHighError,
  UploadRejectedError,
  RateLimitedError,
  ChargePendingError,
  WalletCheckUnavailableError,
  WALLET_CHECK_DISCLAIMER,
  parseCheckRef,
  walletCheckSize,
} from './wallet-check.js';
export type {
  CheckWalletOptions,
  CheckWalletProgress,
  QuoteWalletCheckOptions,
  WalletCheckQuote,
  WalletCheckReport,
  WalletCheckResult,
  WalletCheckSummary,
  WalletCheckPage,
  WalletCheckShare,
  WalletCheckRetry,
  WalletCheckSize,
} from './wallet-check.js';
export {
  fetchTronUpload,
  isTronAddress,
  DEFAULT_WALLET_CHECK_FETCH_OPTIONS,
  TRONGRID_BASE,
} from './wallet-check-fetch.js';
export type {
  WalletCheckChain,
  WalletCheckDepth,
  WalletCheckFetch,
  WalletCheckFetchOptions,
  WalletCheckProgress,
  WalletCheckUpload,
} from './wallet-check-fetch.js';
/**
 * The new-recipient withdrawal hold's pure helpers: the known-recipient key
 * rules (so a wallet can say "first payment to this recipient" before
 * sending), the speed-up code's shape, and the setting/hold readers the
 * client itself uses. See withdrawal-hold.ts.
 */
export {
  withdrawalHoldKey,
  ledgerHoldKey,
  holdKeyNetwork,
  normaliseHoldCode,
  isPlausibleHoldCode,
  parseTransferHold,
  holdKindOfDoc,
  holdFromResponses,
  readWithdrawalHoldSetting,
  HOLD_CODE_PATTERN,
  HOLD_MS,
  HOLD_DISABLE_DELAY_MS,
  HOLD_MAX_ATTEMPTS,
} from './withdrawal-hold.js';
/** "This account can trade", read off an identity stream as the contracts read it. See trading.ts. */
export {readTradingSetting, TRADING_ENABLE_DELAY_MS} from './trading.js';
export type {TradingSetting} from './trading.js';
/**
 * Address-poisoning check: is a destination a lookalike of an address the user already knows (first 3 + last 4
 * characters, case rules per kind). The one rule every client uses. See address-lookalike.ts and
 * the address-poisoning design.
 */
export {findLookalike, sameL1Address, comparablePart, LOOKALIKE_STRONG, LOOKALIKE_WEAK} from './address-lookalike.js';
export type {Lookalike, LookalikeLevel} from './address-lookalike.js';
/**
 * One status wording for every surface (scanner lists and tx page, web
 * wallet, phone Activity): a failed payout reads "Failed — refunded", never
 * "Confirmed". See payout-status.ts.
 */
export {payoutStatus, isPayoutOutcome, FAILED_REFUNDED_LABEL, AWAITING_REFUND_LABEL} from './payout-status.js';
export type {
  PayoutOutcome,
  PayoutHoldState,
  PayoutStatusInput,
  PayoutStatusTone,
  PayoutStatusView,
} from './payout-status.js';
export type {VarnirErrorCode} from './errors.js';
/**
 * Plan limits (@varnir/plan-limits), re-exported so the phone app and other
 * SDK users read the same table and `plan_limit` refusal the servers use.
 * A create refused by a plan cap throws VarnirError code 'PLAN_LIMIT'.
 */
export {
  PLAN_LIMITS,
  PLAN_NAMES,
  PLAN_LIMIT_STATUS,
  parsePlanLimit,
  planLimitMessage,
  checkCap,
  checkWalletClaim,
  limitsIn,
  MPC_ENABLED,
  MPC_UNAVAILABLE_MESSAGE,
  ADVANCED_FAMILIES,
  advancedOffered,
  advancedFamilyOffered,
} from '@varnir/plan-limits';
export type {
  PlanId,
  PlanKind,
  Limit,
  PlanLimits,
  PlanLimitRefusal,
  LimitName,
  EffectivePlan,
} from '@varnir/plan-limits';
export {advancedOfferedOn, advancedSupportedOn} from './advanced-wallets.js';
export {gatewayGet, gatewayGetFromAny, gatewayPost, setGatewayReadSharing} from './gateway-get.js';
export {
  verifyWebhookSignature,
  verifyWebhookRequest,
  WEBHOOK_TIMESTAMP_HEADER,
  WEBHOOK_SIGNATURE_HEADER,
  WEBHOOK_TOLERANCE_SECONDS,
} from './webhooks.js';
export type {VerifyWebhookSignatureOptions, WebhookHeaders} from './webhooks.js';

/**
 * A direct-to-node connection target ({protocol, host, port}) - identical
 * shape for both node-transport.ts's NodeTransport and web-transport.ts's
 * WebTransport, defined once here so a consumer that only needs the type
 * (e.g. wallet-mobile's ledger-nodes.ts, which builds a status URL from
 * one but never constructs either transport) can `import type` it from
 * the main package without pulling in either platform-specific SDK. Real
 * NodeTransport/WebTransport are NOT exported from here - see
 * `/node` and `/web` subpath exports in package.json, and client.ts's own
 * doc comment for why that split matters.
 */
export interface NodeTarget {
  protocol: string;
  host: string;
  port: number | string;
}
export type {
  MinigateTarget,
  WalletLookup,
  L2Lookup,
  Receipt,
  TransactionSummary,
} from './minigate-transport.js';

export {l1AddressProblem, isValidL1Address, assertValidL1Address} from './address.js';
export {
  invoiceIndexKey,
  invoiceToken,
  invoiceIdOf,
  nextFreeInvoiceAmount,
  openInvoicesOf,
  invoiceTermsFor,
  invoiceQuote,
  buildInvoiceCreate,
  buildInvoiceCancel,
  buildPayInvoice,
  buildMemberPayInvoice,
  parseInvoiceAmountTaken,
  INVOICE_DEFAULT_CEILING,
  INVOICE_DEFAULT_TTL_MS,
  TESTNET_INVOICES_CONTRACT,
  type InvoiceFeeTerms,
  type InvoiceFees,
  type InvoiceQuote,
} from './invoices.js';
export {
  invoiceWalletProblem,
  payInvoiceDocProblem,
  payInvoiceFundsProblem,
  payInvoicePayerTenancy,
  payInvoiceApprovalProblem,
  payInvoiceMemberHereProblem,
  entryUmidCandidates,
  ledgerInvoiceMinimumProblem,
  type PayInvoiceFields,
  type PayInvoiceKind,
} from './ledger-invoices.js';
export {invoiceTenancyOf, invoiceCreatorShard, invoiceUnpriceable} from './invoice-tenancy.js';
