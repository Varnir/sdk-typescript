/**
 * Invoices ON THE LEDGER (Varnir.Invoices `create` / `cancel`): the flow behind VarnirClient.createInvoice,
 * cancelInvoice and registerInvoice. A port of the Python reference (src/varnir/_commerce.py) and
 * its hardening; the spec and the retry-safety rules every port follows are the SDK ledger-invoices design
 * (section 6b). The pure builders and helpers are invoices.ts; this file adds the reads, the wallet choice, the retry
 * lookup, the error wording and the scanner registration.
 *
 * In one paragraph: this identity builds and signs the `create` with its own owner key and sends it to the ledger
 * nodes. The pay-to address, the wallet's open invoices (the next free amount), the token's address and decimals and
 * the retry lookup all come from AGREED ledger node reads (invoiceQuorum, never a gateway). The scanner only keeps the
 * display copy (name, description, reference, webhook URL), registered afterwards with the invoice's ledger id.
 *
 * A tenancy member whose tenancy allows member-signed invoices (`invoiceFee.memberSigned: true`, decision
 * the member-signed invoices decision) gets a tenancy invoice: its shard named as an unsigned
 * `$o.tenant` and the fee terms that apply now signed in `invoice.fees`, with no tenant tag (the ledger finds the tenancy
 * from the membership record and checks the terms and the membership again; the ledger-only invoices design
 * step 1). Against an older Varnir.Invoices, which refuses that shape cleanly, the call signs the tagged shape instead
 * (the tag with the terms, `$r.tenant`).
 * Any other member is refused before signing (VALIDATION: the tenancy does not allow member-signed invoices). Every
 * invoice is member-signed straight to the ledger; the tenancy gateway's invoice route is retired
 * (the ledger-only invoices design).
 */
import {sha256} from '@noble/hashes/sha256';
import {bytesToHex, utf8ToBytes} from '@noble/hashes/utils';
import {VarnirError, type VarnirErrorCode} from './errors.js';
import {LEDGER_TX_TTL_MS} from './expiry.js';
import {
  buildInvoiceCancel,
  buildMemberPayInvoice,
  buildPayInvoice,
  buildInvoiceCreate,
  INVOICE_DEFAULT_TTL_MS,
  invoiceIdOf,
  invoiceIndexKey,
  invoiceQuote,
  invoiceTermsFor,
  invoiceToken,
  nextFreeInvoiceAmount,
  openInvoicesOf,
  TESTNET_INVOICES_CONTRACT,
  type InvoiceFees,
} from './invoices.js';
import {invoiceCreatorShard, invoiceTenancyOf, invoiceUnpriceable} from './invoice-tenancy.js';
import {chainConfig, chainFromLedgerCode, depositMinimum, fromRawAmount, toRawAmount, VARNIR_CHAINS, type VarnirChainConfig, type VarnirChainInput, type VarnirNetworkConfig} from './networks.js';
import {orderNeedsApproval} from './order-proposals.js';
import {LedgerRejection, type LedgerResponse} from './send-to-any-node.js';
import {membershipMasterOf} from './tenant-membership.js';
import {membershipProblem, shardIndexFor, shardStreamId, signingMode, tenantMemberHash} from './tenant-tag.js';
import type {VarnirWallet} from './varnir-client.js';

type Rec = Record<string, any>;
const isObj = (v: unknown): v is Rec => typeof v === 'object' && v !== null && !Array.isArray(v);
const HEX64 = /^[0-9a-f]{64}$/;
/** A token given by address (hex, with or without 0x, or Tron base58) rather than by symbol. */
const TOKEN_ADDRESS = /^((0x)?[0-9a-fA-F]{20,}|T[1-9A-HJ-NP-Za-km-z]{33})$/;
/** The scanner's refusals that only mean "not yet": it cannot see the new invoice, or the ledger could not be read. */
const REGISTER_LAG =
  /may not have reached every node|could not be read just now|No such invoice on the ledger|is not one of this identity's wallets here|created that stream is not on the ledger/i;
/** Varnir.Invoices' own refusals of THIS wallet (walletRefusal): another wallet of the account may do. */
const WALLET_REFUSAL = /Invoices - (the wallet (is not a deposit wallet|is a signing record|was replaced|cannot take an invoice)|\$o\.wallet is not a wallet|Bitcoin invoices are not paid)/;
/** The refusal kind (anchored on the contract's phrase); its number is never followed. */
const AMOUNT_TAKEN_KIND = /Invoices - INVOICE_AMOUNT_TAKEN \d/;
/** A Varnir.Invoices from before the tag-free create: its first check refuses `invoice.fees` as an unknown field. */
const OLDER_INVOICES_CONTRACT = /Invoices - invoice\.fees is not a field/;
/**
 * How long after a token's `$expire` a transaction a node accepted may still commit: the node's contract run timeout
 * (20 minutes) plus 5 minutes (the servers' environment variables GAS_MOVE_UNCONFIRMED_SUBMIT_MS, the memory-tuning notes),
 * then a clock-skew margin.
 */
const LATE_COMMIT_WINDOW_MS = 25 * 60 * 1000;
const CLOCK_SKEW_MARGIN_MS = 60 * 1000;
/** An invoice amount has at most 30 digits (Varnir.Invoices INVOICE_AMOUNT). */
const MAX_AMOUNT_DIGITS = 30;
/** The most a followed next free amount may lie above the asked one (the contract's INVOICE_LIMIT_OPEN_BOUND). */
const NEXT_FREE_MAX_STEPS = 50n;
/** The longest a retry token may lie ahead (it is the transaction's own expiry). */
const MAX_TOKEN_AHEAD_MS = 30 * 60 * 1000;
const NINETY_DAYS_MS = 90 * 86_400_000;

/** A freshly raised invoice. From createInvoice (on the ledger) every field is set; from createScannerInvoice only `id`, `path`, `url` (and `wallets`). */
export interface VarnirInvoice {
  id: string;
  /** The pay page path ("/pay/<id>"), or the scanner's own. */
  path: string;
  /** apiBaseUrl + path: the hosted pay page to give the payer. */
  url: string;
  /** createScannerInvoice({newWallets}): the wallets created for it. A ledger invoice: the one wallet it is paid to. */
  wallets?: VarnirWallet[];
  /** The address the payer pays into (the invoice's wallet, as the ledger holds it). */
  address?: string;
  /** The chain alias ("niles"). */
  chain?: VarnirChainInput;
  /** "#native", or the token's address as the registry keys it. */
  token?: string;
  /**
   * What the invoice asks, as a human decimal and in raw units. With `onAmountTaken: 'nextFree'` this may be the NEXT
   * FREE amount, not the one asked: `amountAdjusted` says so, and the payer must pay exactly this.
   */
  amount?: string;
  rawAmount?: string;
  amountAdjusted?: boolean;
  /** The invoice's wallet stream id. */
  walletId?: string;
  /** The invoice's expiry, ms since the epoch. */
  expiresAt?: number;
  /** The `create` transaction (the invoice id is sha256(umid + "invoice")). null when a retry found it without one. */
  umid?: string | null;
  /**
   * Whether the scanner holds the display copy (name, description, reference, webhook URL). false: the invoice EXISTS on
   * the ledger and is payable, but the scanner refused the copy (`registrationError`): fix it and call registerInvoice,
   * never create the invoice again.
   */
  registered?: boolean;
  registrationError?: string;
  /** A tenancy (member-signed) invoice: the tenancy, the member's shard and the fee terms signed into it. */
  tenant?: {id: string; shardId: string; fees: InvoiceFees};
}

/** A cancelled invoice: its id and the `cancel` transaction (null when a re-read after a lost reply found it cancelled without one). */
export interface VarnirInvoiceCancel {
  id: string;
  umid: string | null;
}

/** An invoice paid from a ledger balance (`payinvoice`), as VarnirClient.payInvoice reports it. */
export interface VarnirInvoicePayment {
  invoiceId: string;
  umid: string;
  /** True when the new-recipient hold took the payment: debited and reserved, released or returned later. */
  held: boolean;
  /** The hold's stream id (what cancelHeldTransfer takes) and when it ends by itself. */
  holdId?: string;
  holdUntil?: string;
  /**
   * Set when the payment was over a co-sign or treasury threshold: nothing moved, a proposal awaits its confirmers.
   * `tenantFee` (M-B, a member's tagged payment with tag-free fees on): the payer's tenancy fee the raise took into
   * escrow, as TransferProposal.tenantFee (paid to `shard` at the confirm, refunded on a void or expiry). Absent when the
   * proposal holds no fee.
   */
  proposal?: {id: string; umid: string; tenantFee?: {state: string; shard: string; tenantId?: string; fee?: string; asset?: string}};
  /**
   * About the most the invoice's tenancy takes from the amount (`s`, the invoice's snapshot terms; "0" for a hub or
   * malformed invoice). The ledger takes the lower of the snapshot and the tenancy's current rule, clamped to Varnir's
   * current ceiling and to half the amount, so usually less; but where Varnir's ceiling has no row for the asset it
   * never takes less than the snapshot's minimum, nor 0 while the snapshot has a rate, so a fee this quotes as 0 can be
   * 1 smallest unit. It is fee-free when the creator has left, the tenancy is suspended, or past its float's overdraft.
   * The merchant receives amount - s.
   */
  serviceFee: string;
  /** The payer's own tenancy fee `t`, debited on top of the amount (the tag's maxFee; "0" for an untagged payer). */
  payerFee: string;
  /** The tenancy shards the payment writes: the invoice creator's (`invoice`) and the member payer's own (`payer`). */
  shardIds: {invoice?: string; payer?: string};
}

/** payInvoice's options. */
export interface PayInvoiceOptions {
  /** The transaction's `$expire` (ms since the epoch), default now + 3 minutes. */
  expireAt?: number;
  /**
   * The tenancy this identity pays as a member of, when it is not the invoice's own (decision Q2): its payment carries
   * that tenancy's tag and fee. A member of the invoice's own tenancy is tagged without it.
   */
  tenant?: {id: string};
  /**
   * 'refuse': a caller that cannot name a tenancy or show a member's fee (a wallet window, an agent tool) signs nothing
   * for a payer with a live membership record, and gets a plain refusal (payInvoiceMemberHereProblem). Default 'allow'.
   */
  asMember?: 'allow' | 'refuse';
  /**
   * The most the payer's own tenancy fee may be (smallest units, a string): a wallet passes the `payerFee` its approval
   * showed (quotePayInvoice), and a higher fee when the payment is built is PRICE_TOO_HIGH, before signing.
   */
  maxPayerFee?: string;
}

/** quotePayInvoice's options: payInvoice's, and the signing key to run the approval check (Q4) with. */
export interface QuotePayInvoiceOptions {
  expireAt?: number;
  tenant?: {id: string};
  asMember?: 'allow' | 'refuse';
  /** The public key that will sign (hex): its listing on the identity is read and the approval check (Q4) run. */
  publicKeyHex?: string;
}

/** What paying an invoice would sign (quotePayInvoice): nothing is signed. */
export interface VarnirInvoicePayQuote {
  invoiceId: string;
  /** 'hub', 'tenancy', or 'malformed' (a tenancy invoice the ledger pays fee-free, naming no shard). */
  kind: PayInvoiceKind;
  /** The invoice's ledger network code, token key ('#native' or the registry key), raw amount, creator and wallet. */
  network: string;
  token: string;
  amount: string;
  creator: string;
  wallet: string;
  /** The invoice's tenancy ('tenancy' invoices only), else null. */
  invoiceTenantId: string | null;
  /** The tenancy whose tag the payment carries (the payer's), or null when it is paid untagged. */
  payerTenantId: string | null;
  /** As VarnirInvoicePayment: about the most the invoice's tenancy takes from the amount, and the payer's own fee. */
  serviceFee: string;
  payerFee: string;
  shardIds: {invoice?: string; payer?: string};
  /** Whether the approval check (Q4) ran (a `publicKeyHex` was given). */
  keyChecked: boolean;
}

export interface CreateInvoiceOptions {
  /** What the invoice is for, shown to the payer (the scanner's display copy). Required. */
  name: string;
  /** A human decimal ("25.50"), scaled to raw units at the asset's decimals. */
  amount: string;
  /** The chain to invoice on: one of this account's wallets there is reused (or one claimed). Not needed with `walletId`. */
  chain?: VarnirChainInput;
  /** A wallet of this identity to pay into (its chain is read from the ledger). */
  walletId?: string;
  /** "native" (default), a token address from the registry, or its symbol ("USDT", unambiguous on the chain). */
  currency?: string;
  /** Always claim a fresh wallet (counts towards the plan's wallet allowance). Refused together with `fixedExpireAt`. */
  newWallet?: boolean;
  /** The key method of the wallets to reuse or claim. Default 'standard'. */
  keyMethod?: 'standard' | 'mpc-tss';
  /** The invoice's expiry, ms since the epoch. Refused together with `fixedExpireAt`. */
  expiresAt?: number;
  /** The invoice's life in seconds (from now, or with `fixedExpireAt` from the token minus 3 minutes). */
  expiresIn?: number;
  /**
   * An amount already open on the wallet for this asset: 'refuse' (default, decision 2026-11-25 #4) throws with
   * `error.nextFreeAmount`; 'nextFree' opts in to that amount (`amountAdjusted`).
   */
  onAmountTaken?: 'refuse' | 'nextFree';
  description?: string;
  reference?: string;
  callbackUrl?: string;
  /**
   * The RETRY TOKEN (ms since the epoch, a few minutes ahead, at most 30; unique per logical request: add random
   * milliseconds). It is the transaction's `$expire` and the invoice's expiry derives from it. A call again with the
   * same arguments and the same token first looks for the first call's invoice on the ledger and returns it.
   */
  fixedExpireAt?: number;
  /**
   * A tenancy member's invoice carries the tenancy's fees (member-signed). 'refuse' signs nothing for one
   * (VALIDATION) and creates only a hub invoice: for a caller, such as a wallet's approval screen, that showed
   * no fees and must not sign any. Default 'allow'.
   */
  tenancyInvoice?: 'allow' | 'refuse';
  /** The old scanner-only form: refused here (VALIDATION). Use createScannerInvoice. */
  wallets?: never;
  /** The old scanner-only form: refused here (VALIDATION). Use createScannerInvoice. */
  newWallets?: never;
}

export interface RegisterInvoiceOptions {
  name: string;
  description?: string;
  reference?: string;
  callbackUrl?: string;
}

/** A read of one stream: the document, or null with why (an agreed absence's `why` starts "not found on"). */
export interface InvoiceRead {
  doc: Rec | null;
  why: string;
}

/** What the flow needs from VarnirClient. Every call goes through the client at call time, so a test can stub its seams. */
export interface InvoiceHost {
  readonly identity: string;
  readonly config: VarnirNetworkConfig;
  readonly nodeReadQuorum: number;
  readonly allowSingleNodeInvoiceReads: boolean;
  /** Whether this client holds the identity's own key (an apiKey-only client cannot sign a ledger transaction). */
  hasOwnerKey(): boolean;
  /** Ledger node reads with `quorum` agreeing nodes, never a gateway fallback. */
  read(ids: string[], quorum: number): Promise<Map<string, InvoiceRead>>;
  /** The signed entry `{$sigs, $tx}`: `$tx` signed once with the identity's key, `$sigs` keyed by the identity. */
  sign(tx: Rec): {$sigs: Record<string, string>; $tx: Rec};
  /** Send a signed entry to the ledger nodes; `entryLabel` routes a tenancy write to its family's node. */
  send(entry: {$sigs: Record<string, string>; $tx: Rec}, entryLabel?: string): Promise<LedgerResponse>;
  listWallets(): Promise<VarnirWallet[]>;
  createWallet(chain: VarnirChainInput, keyMethod: 'standard' | 'mpc-tss'): Promise<VarnirWallet>;
  /** A signed POST to the scanner; throws a classified VarnirError on a refusal. */
  apiPost(path: string, routeTag: string, body: Rec): Promise<unknown>;
  /** A caller's token address as the registry keys it on `network` (Tron base58 decoded; refusals before any read). */
  registryTokenKey(network: string, token: string): string;
  /**
   * The signing key's stake, its authority hash (sha256 of the key as the ledger stores it, the key its restrictions are
   * kept under) and the policy the key listing reports (listLedgerKeys), or null when the key is not among the
   * identity's keys. Read only for a payment that names a tenancy. `publicKeyHex`: that key instead of this client's own
   * (quotePayInvoice, for a reader that does not hold the key).
   */
  signingKey(publicKeyHex?: string): Promise<{stake: number; hash: string; policy: unknown} | null>;
  /**
   * Whether tag-free tenancy fees (`tenantFeeFromIdentity`) are on (VarnirClient.readTagFreeFeesOn); `fresh`: ask the
   * nodes now, for the last check before signing. Anything that fails is OFF. Read only for a member's tagged payment the
   * approval check (decision Q4) would otherwise refuse (M-B).
   */
  tagFreeFeesOn(fresh: boolean): Promise<boolean>;
}

type Wallet = VarnirWallet;

interface WalletView {
  id: string;
  address: string | null;
  network: string;
  state: Rec | null;
  wallet: Wallet;
  problem: string | null;
  unreadable: boolean;
}

interface Tenancy {
  id: string;
  version: number;
  shardId: string;
  fees: InvoiceFees;
}

interface CallContext {
  contract: string;
  cfg: VarnirChainConfig & {alias: VarnirChainInput};
  tokenKey: string;
  decimals: number;
  askedRaw: string;
  expires: number;
  nextFreeMode: boolean;
  fixedExpireAt: number | undefined;
  display: RegisterInvoiceOptions;
  tenancy: Tenancy | null;
  /** Whether this call has signed a create yet: "nothing was signed" is true only while it has not. */
  signedAny: boolean;
}

class TryNextWallet {
  constructor(readonly error: VarnirError) {}
}

function fail(code: VarnirErrorCode, message: string, cause?: unknown): VarnirError {
  return new VarnirError(code, message, cause === undefined ? undefined : {cause});
}

const notFoundRead = (why: string) => String(why).startsWith('not found on');
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** What is true about this call's signatures so far: nothing signed, or every signed create refused (nothing committed). */
function signedNote(ctx: {signedAny: boolean} | null): string {
  return ctx?.signedAny ? 'Every create this call signed was refused, so nothing was committed.' : 'Nothing was signed.';
}

function nextAmountTooLong(ctx: {signedAny: boolean} | null): VarnirError {
  return fail(
    'VALIDATION',
    `This amount is taken on the wallet and the next free amount would have more than 30 digits, which no invoice may have. ${signedNote(ctx)} Use another amount or wallet.`,
  );
}


/** How an invoice is paid on the ledger: 'hub' (no tenancy; `tenantId` null or absent), 'tenancy' (names the creator's shard), 'malformed' (a tenancy invoice the ledger pays fee-free, naming no shard). */
export type PayInvoiceKind = 'hub' | 'tenancy' | 'malformed';

/** The invoice fields a payment is built from (payInvoiceDocProblem). */
export interface PayInvoiceFields {
  wallet: string;
  creator: string;
  network: string;
  token: string;
  amount: string;
  key: unknown;
  kind: PayInvoiceKind;
  /** The invoice's tenancy ('tenancy' only), and the fee terms it snapshotted. */
  tenantId: string | null;
  fees: InvoiceFees | null;
}

/**
 * Pay-an-invoice pre-sign checks that depend only on the invoice document (vectors: pay-invoice.json, and with
 * `tenancy: true` pay-invoice-tenancy.json). Returns the refusal `{code, message}` (the SDK error code and text) or the
 * fields the payment is built from. Without `{tenancy: true}` a tenancy invoice (any `tenantId` but null or absent) is
 * refused, as before: the form the agent server and the eight ports call until they build tenancy payments.
 */
export function payInvoiceDocProblem(
  invoiceId: string,
  payer: string,
  doc: Rec,
  now: number,
  options: {tenancy?: boolean} = {},
): {error: {code: string; message: string}; fields?: undefined} | {error?: undefined; fields: PayInvoiceFields} {
  const refuse = (code: string, message: string) => ({error: {code, message}});
  if (doc.kind !== 'varnir.invoice') return refuse('NOT_FOUND', `${invoiceId} is not an invoice.`);
  if (doc.creator === payer) return refuse('VALIDATION', 'an invoice cannot be paid by its own creator.');
  if (doc.state !== 'open') return refuse('ALREADY_SETTLED', `this invoice is ${String(doc.state)}, not open.`);
  if (typeof doc.expires !== 'number' || doc.expires <= now) return refuse('ALREADY_SETTLED', 'this invoice has expired.');
  const kind: PayInvoiceKind = doc.tenantId === null || doc.tenantId === undefined ? 'hub' : invoiceTenancyOf(doc);
  if (kind !== 'hub' && options.tenancy !== true) {
    return refuse('VALIDATION', 'this invoice belongs to a tenancy: paying it from a balance is not supported yet, pay its address on L1. Nothing was signed.');
  }
  const {wallet, creator, network, token, amount, key} = doc as Rec;
  if (typeof wallet !== 'string' || !HEX64.test(wallet) || typeof creator !== 'string' || !HEX64.test(creator)) return refuse('VALIDATION', 'the invoice names no wallet or creator.');
  if (typeof network !== 'string' || typeof token !== 'string' || typeof amount !== 'string' || !/^[1-9][0-9]*$/.test(amount)) return refuse('VALIDATION', 'the invoice has no readable asset or amount.');
  const tenancy = kind === 'tenancy';
  return {fields: {wallet, creator, network, token, amount, key, kind, tenantId: tenancy ? doc.tenantId : null, fees: tenancy ? doc.fees : null}};
}

/**
 * The wallet-index and balance checks of paying an invoice, after payInvoiceDocProblem: a refusal `{code, message}` or
 * null. `payerFee` is the payer's own tenancy fee `t` (a member payer's tag), taken on top of the amount: the balance
 * must cover both.
 */
export function payInvoiceFundsProblem(
  invoiceId: string,
  fields: {network: string; token: string; amount: string; key: unknown},
  walletDoc: Rec | null | undefined,
  payerDoc: Rec | null | undefined,
  payerFee = '0',
): {code: string; message: string} | null {
  const entry = walletDoc && isObj(walletDoc.openInvoices) && typeof fields.key === 'string' ? (walletDoc.openInvoices as Rec)[fields.key] : undefined;
  if (!isObj(entry) || entry.invoiceId !== invoiceId) return {code: 'ALREADY_SETTLED', message: "the merchant's wallet no longer lists this invoice as open."};
  if (entry.reserved !== undefined) return {code: 'VALIDATION', message: 'a payment of this invoice is already held; it is paid or returned when that hold ends.'};
  const layer2 = payerDoc && isObj(payerDoc.layer2) ? ((payerDoc.layer2 as Rec)[fields.network] as Rec | undefined) : undefined;
  const balanceText = layer2 && isObj(layer2[fields.token]) ? ((layer2[fields.token] as Rec).balance as unknown) : '0';
  const balance = typeof balanceText === 'string' && /^[0-9]+$/.test(balanceText) ? BigInt(balanceText) : BigInt(0);
  if (balance < BigInt(fields.amount)) return {code: 'INSUFFICIENT_BALANCE', message: 'the balance is below the invoice amount (a payment is never split between the balance and L1). Nothing was signed.'};
  if (balance < BigInt(fields.amount) + BigInt(payerFee)) {
    return {code: 'INSUFFICIENT_BALANCE', message: `the balance is below the invoice amount plus this identity's tenancy fee of ${payerFee} (a payment is never split between the balance and L1). Nothing was signed.`};
  }
  return null;
}

/**
 * The payer's membership record (`tm`), or null. No lease: any record counts, as the ledger counts it
 * (testnet 1.0.168); `tm.expires` is not read. `_at` is kept for callers' signatures.
 */
function liveRecord(payerDoc: Rec | null | undefined, _at?: number): Rec | null {
  return payerDoc && isObj(payerDoc.tm) ? (payerDoc.tm as Rec) : null;
}

/**
 * Whether the payer pays as a tenancy member, from the payer's own document (decisions Q1, Q2 of
 * the tenancy invoice-payment decisions): a member's payment always carries its tenancy's tag.
 * `at` is the latest time the payment can reach the ledger: max(now, $expire).
 *
 * - `named` (the caller's `tenant.id`) is taken as given: the membership is checked against that tenancy's master
 *   when the payment is built.
 * - No membership record (`tm`): pays untagged (`tenantId: null`). The ledger counts such a payer as no member either
 *   (tenantAssertMember). There is no lease: a record past its `expires` is still a membership.
 * - A record whose hash is sha256(tenantId|""|payer|varnir.tenant.member) for the invoice's own `tenantId`: a member of
 *   the invoice's tenancy, tagged automatically (`tenantId`).
 * - Any other record naming its tenancy (`tm.m`): `{lookup: tm.m}` until `recordMaster` (that master, read with agreed
 *   reads; null when the nodes agree it is absent) is given. Then: no such tenancy, or a record it revoked
 *   (`issued <= revokedBefore`), pays untagged; a suspended tenancy is CONTRACT_REJECTED; a record that does not match
 *   the master's hash is VALIDATION; a live membership must be named by the caller (VALIDATION).
 * - An older record without `tm.m`: the caller must name its tenancy (VALIDATION).
 */
export function payInvoicePayerTenancy(
  invoice: Rec,
  payer: string,
  payerDoc: Rec | null | undefined,
  at: number,
  named: string | null = null,
  recordMaster?: Rec | null,
):
  | {error: {code: string; message: string}; tenantId?: undefined; named?: undefined; lookup?: undefined}
  | {error?: undefined; tenantId: string | null; named: boolean; lookup?: undefined}
  | {error?: undefined; tenantId?: undefined; named?: undefined; lookup: string} {
  if (named !== null) return {tenantId: named, named: true};
  const tm = liveRecord(payerDoc, at);
  if (!tm) return {tenantId: null, named: false};
  const own = typeof invoice.tenantId === 'string' && HEX64.test(invoice.tenantId) ? invoice.tenantId : null;
  if (own && tm.h === tenantMemberHash({tenantId: own}, payer)) return {tenantId: own, named: false};
  const m = membershipMasterOf(tm);
  const refuse = (code: string, message: string) => ({error: {code, message}});
  if (!m) {
    return refuse('VALIDATION', "This identity belongs to a tenancy that its membership record does not name, and a member's payment carries its tenancy's tag: pass tenant: {id} naming that tenancy. Nothing was signed.");
  }
  if (recordMaster === undefined) return {lookup: m};
  if (recordMaster === null || recordMaster.kind !== 'varnir.tenant' || recordMaster.tenantId !== m) return {tenantId: null, named: false};
  if (tm.h !== tenantMemberHash(recordMaster, payer)) {
    return refuse(
      'VALIDATION',
      m === own
        ? "This identity's membership record names this invoice's tenancy but does not match it (it may be out of date): join the tenancy again, or pay the invoice's address on L1. Nothing was signed."
        : `This identity's membership record names tenancy ${m} but does not match it (it may be out of date): join the tenancy again, or pay the invoice's address on L1. Nothing was signed.`,
    );
  }
  const revokedBefore = Number.isSafeInteger(recordMaster.revokedBefore) ? recordMaster.revokedBefore : 0;
  if (!(Number.isSafeInteger(tm.issued) && tm.issued > revokedBefore)) return {tenantId: null, named: false};
  if (recordMaster.suspended) return refuse('CONTRACT_REJECTED', suspendedMessage(m));
  return refuse(
    'VALIDATION',
    `This identity belongs to tenancy ${m}${typeof recordMaster.parentId === 'string' ? ` (a sub-tenancy of ${recordMaster.parentId})` : ''}, not the invoice's, and a member's payment carries its own tenancy's tag: pass tenant: {id: '${m}'} to pay as its member. Nothing was signed.`,
  );
}

function suspendedMessage(tenantId: string): string {
  return `This identity's tenancy ${tenantId} is suspended, so a payment tagged with it is refused (revoked or suspended): leave the tenancy, or pay the invoice's address on L1. Nothing was signed.`;
}

/**
 * The refusal for a caller that cannot name a tenancy or show a member's fee (the wallet window, the agent tool,
 * `payInvoice({asMember: 'refuse'})`), or null: a payer with a membership record (`tm`; no lease, `expires` unread). Read
 * from the payer's own document only, so a record its tenancy revoked is refused here too.
 */
export function payInvoiceMemberHereProblem(payerDoc: Rec | null | undefined, at: number): {code: string; message: string} | null {
  const tm = liveRecord(payerDoc, at);
  if (!tm) return null;
  const m = membershipMasterOf(tm);
  return {
    code: 'VALIDATION',
    message: `This identity belongs to ${m ? `tenancy ${m}` : 'a tenancy'}; paying invoices from the balance as a tenancy member is not available here yet. Pay the invoice's address on L1. Nothing was signed.`,
  };
}

/**
 * The key and approval refusals of paying an invoice (decision Q4), or null: a payment that names a tenancy (a tenancy
 * invoice, or a member payer's tag) is never raised for a co-signer's or the treasury's approval, so it is refused
 * before signing when it would be. An untagged payment of a hub invoice is not checked: it may be raised as a
 * proposal, as before.
 *
 * `tagFreeOn` (M-B, the held-fee decision for policy members): with tag-free tenancy fees on, the
 * ledger takes a member's TAGGED payment from a key with a spending policy (the policy measures amount plus fee) and
 * raises one that needs approval with the payer's tenancy fee held in escrow on the proposal, so neither is refused
 * here: the ledger enforces the policy. Off (the default, and whenever the switch could not be read), both are refused
 * as before, as the ledger refuses them. An untagged payment of a tenancy invoice is refused either way.
 *
 * `key` is the signing key's stake and authority hash (null: not among the identity's keys, the retryable
 * NODE_UNREACHABLE). Its spending policy is read where the contract reads it, `payerDoc.restrictions[hash].policy` (the
 * agreed read), and `key.policy` (the key listing) counts too. A key with a policy cannot send a tagged payment at all
 * (the ledger refuses it). The approval rule is Varnir.CryptoTransfer's, which orderNeedsApproval implements: a treasury
 * identity and a key below stake 100 over `requiresTreasury` (a key below 80 in the first branch, one of 80 to 99
 * raising without `$o.approved` in the second; both propose), or the key's own `coSignOver` (the asset's rule first)
 * exceeded by the amount.
 */
export function payInvoiceApprovalProblem(
  payerDoc: Rec | null | undefined,
  key: {stake: number; hash?: string; policy?: any} | null,
  give: {network: string; token: string; amount: string},
  o: {tagged: boolean; tenancyInvoice: boolean; tagFreeOn?: boolean},
): {code: string; message: string} | null {
  if (!o.tagged && !o.tenancyInvoice) return null;
  if (!key) {
    return {code: 'NODE_UNREACHABLE', message: "this client's key was not found among the identity's ledger keys, so whether the payment needs approval is unknown. Nothing was signed. Try again."};
  }
  const restrictions = payerDoc && isObj(payerDoc.restrictions) ? (payerDoc.restrictions as Rec) : {};
  const entry = typeof key.hash === 'string' && isObj(restrictions[key.hash]) ? (restrictions[key.hash] as Rec) : null;
  const policy = (entry && entry.policy) || key.policy || null;
  const held = o.tagged && o.tagFreeOn === true;
  if (o.tagged && policy && !held) {
    return {
      code: 'VALIDATION',
      message: "a key with a spending policy cannot send a payment tagged with its tenancy (the ledger refuses it): pay with the identity's owner key, or pay the invoice's address on L1. Nothing was signed.",
    };
  }
  if (!held && orderNeedsApproval(payerDoc as any, {stake: key.stake, policy}, give)) {
    return {
      code: 'VALIDATION',
      message: `this payment needs a co-signer's or the treasury's approval, and a payment that names a tenancy (${o.tenancyInvoice ? 'a tenancy invoice' : "the payer's tenancy tag"}) cannot be raised for approval: pay with the identity's owner key, or pay the invoice's address on L1. Nothing was signed.`,
    };
  }
  return null;
}

/**
 * The umids a signed entry can have on the ledger (Activeledger TransactionId.of, the minigate's umid.ts): at network
 * build 51103 or more sha256(JSON.stringify($tx)), below it sha256 of the whole entry as sent ($sigs included; the client
 * sends no node fields). Both are tried: the client does not know the nodes' build.
 */
export function entryUmidCandidates(entry: {$sigs: Record<string, string>; $tx: Rec}): string[] {
  const hash = (text: string) => bytesToHex(sha256(utf8ToBytes(text)));
  return [hash(JSON.stringify(entry.$tx)), hash(JSON.stringify(entry))];
}

/** A token call never claims a wallet: the caller must claim one, or name the one the failed first call claimed. */
function noUsableWallet(ctx: {signedAny: boolean} | null): VarnirError {
  return fail(
    'VALIDATION',
    `no usable wallet: claim one with createWallet() and pass walletId (a call with fixedExpireAt never claims a wallet, as the first call may have claimed one the wallet list does not show yet: its failure carried it as error.walletId). ${signedNote(ctx)}`,
  );
}

function amountTakenError(amountRaw: string, free: string, cause?: unknown): VarnirError {
  const error = fail(
    'CONTRACT_REJECTED',
    `Invoices - INVOICE_AMOUNT_TAKEN ${free}: an open invoice on this wallet already asks for ${amountRaw}, and nothing was adjusted. Use ${free} (the next free amount), another wallet, or onAmountTaken: 'nextFree'`,
    cause,
  );
  // Set here, where the SDK computed it from an agreed read: never parsed from node text.
  error.nextFreeAmount = free;
  return error;
}

/** A wallet network spelling ("niles", "TRX-NILE") as a chain alias, or null. */
function aliasOf(network: string): VarnirChainInput | null {
  const n = String(network).toLowerCase();
  if (n in VARNIR_CHAINS) return n as VarnirChainInput;
  return chainFromLedgerCode(network);
}

/** The token registry document as entries, with decimals as stored (never defaulted: an entry without them cannot scale an amount). */
function registryEntries(doc: Rec): {network: string; address: string; symbol: string; decimals: unknown; enabled: boolean}[] {
  const out: {network: string; address: string; symbol: string; decimals: unknown; enabled: boolean}[] = [];
  const tokens = isObj(doc.tokens) ? doc.tokens : {};
  for (const [network, entries] of Object.entries(tokens)) {
    if (!isObj(entries)) continue;
    for (const [address, meta] of Object.entries(entries)) {
      const m = isObj(meta) ? meta : {};
      // Absent means enabled, as listTokens reads it.
      out.push({network, address, symbol: typeof m.symbol === 'string' ? m.symbol : address, decimals: m.decimals, enabled: m.enabled !== false});
    }
  }
  return out;
}

/**
 * Why Varnir.Invoices would refuse this wallet state (the cheap checks, as its walletRefusal: a field counts when it is
 * PRESENT, null included), else null. `tenantId`: the creator's tenancy on a member-signed invoice, whose own deposit
 * fee rule does not stop the wallet.
 */
export function invoiceWalletProblem(state: unknown, tenantId: string | null = null): string | null {
  if (!isObj(state)) return null;
  if ('role' in state && state.role !== 'deposit') return 'it is not a deposit wallet';
  if ('type' in state) return 'it is not a wallet';
  if ('utxoBook' in state || ['btc', 'btc-testnet4', 'btc-signet', 'btc-regtest'].includes(String(state.network ?? '').toLowerCase())) {
    return 'Bitcoin invoices are not paid on the ledger yet';
  }
  const fields: [string, string][] = [
    ['signed', 'it is a signing record'],
    ['btc', 'it is a signing record'],
    ['sender', 'it is a signing record'],
    ['umidActual', 'it is a signing record'],
    ['preSignedStream', 'it is a signing record'],
    ['replacedBy', 'it was replaced: use its replacement'],
    ['retired', 'it is retired'],
    ['mpcFrozen', 'it is frozen'],
    ['mpcPurged', 'it is purged'],
  ];
  for (const [field, why] of fields) if (field in state) return why;
  if ('mpcProtocol' in state && !('mpcCanary' in state) && !(isObj(state.diffConfirmed) && state.diffConfirmed.sig)) {
    return 'the Advanced wallet has no canary signature or signed proof yet';
  }
  if (state.depositFeeRule !== undefined && state.depositFeeRule !== null) {
    if (tenantId && isObj(state.depositFeeRule) && state.depositFeeRule.tenantId === tenantId) return null;
    return "it carries a tenancy's deposit fee, so only that tenancy's gateway can invoice on it";
  }
  return null;
}

export class LedgerInvoices {
  /** registerInvoice: retries while the scanner has not seen the new invoice yet, and the pause before each (ms). Static so a test can set 0. */
  static registerRetries = 8;
  static registerRetryDelayMs = 1500;
  /** createInvoice: `create` transactions one call may sign for one wallet while it follows clashes. */
  static createAttempts = 4;
  /** Backoff between reads of a wallet this call just claimed (AssignOwner returns before every node applied it). */
  static claimedWalletReadDelaysMs: readonly number[] = [250, 500, 1000, 2000, 4000];

  /**
   * Whether this client still signs a tenancy create tag-free. False after the ledger refused that shape as an older
   * Varnir.Invoices would ("invoice.fees is not a field"); the tagged shape is taken by both versions (review I2).
   */
  private tagFreeCreate = true;

  constructor(private readonly host: InvoiceHost) {}

  // ── create ─────────────────────────────────────────────────────────────

  async createInvoice(options: CreateInvoiceOptions): Promise<VarnirInvoice> {
    const host = this.host;
    const o = (options ?? {}) as CreateInvoiceOptions & Rec;
    const contract = this.invoicesContract();
    this.requireInvoiceQuorum('createInvoice');
    if (o.wallets !== undefined || o.newWallets !== undefined) {
      throw fail(
        'VALIDATION',
        'createInvoice now creates the invoice on the ledger, for one wallet in one asset (chain, walletId, newWallet). The old wallets / newWallets form is createScannerInvoice. Over the agent server (MCP create_invoice, REST POST /v1/createInvoice) pass chain, walletId or newWallet the same way.',
      );
    }
    if (typeof o.name !== 'string' || !o.name.trim()) throw fail('VALIDATION', 'createInvoice: a name is required.');
    const mode = o.onAmountTaken ?? 'refuse';
    if (mode !== 'nextFree' && mode !== 'refuse') throw fail('VALIDATION', "onAmountTaken must be 'nextFree' or 'refuse'.");
    if (o.walletId !== undefined && o.newWallet) throw fail('VALIDATION', 'Give either walletId or newWallet, not both.');
    const token = o.fixedExpireAt;
    if (o.newWallet && token !== undefined) {
      throw fail('VALIDATION', 'A retry (fixedExpireAt) must name the wallet the first call used: pass walletId, not newWallet: true (a new call would claim another wallet).');
    }
    if (o.walletId === undefined && o.chain === undefined) throw fail('VALIDATION', 'createInvoice: give a chain, or the walletId to pay into.');
    const keyMethod = o.keyMethod ?? 'standard';
    if (keyMethod !== 'standard' && keyMethod !== 'mpc-tss') throw fail('VALIDATION', "keyMethod must be 'standard' or 'mpc-tss'.");
    if (!host.hasOwnerKey()) {
      throw fail(
        'NOT_OWNER',
        "Only the identity's own owner key may create an invoice on the ledger: this client was built with an API key only. Construct it with privateKeyHex (or use createScannerInvoice on a network whose scanner has no ledger invoices). Nothing was signed.",
      );
    }
    const now = Date.now();
    if (token !== undefined) {
      if (o.expiresAt !== undefined) {
        throw fail('VALIDATION', "fixedExpireAt (the retry token) already fixes the invoice's expiry: give expiresIn, or nothing, with it, not expiresAt.");
      }
      if (!Number.isSafeInteger(token)) throw fail('VALIDATION', 'fixedExpireAt must be a time in ms.');
      if (token > now + MAX_TOKEN_AHEAD_MS) {
        throw fail(
          'VALIDATION',
          "fixedExpireAt is the transaction's expiry and the default invoice expiry derives from it: a few minutes ahead, at most 30 minutes (the ledger allows an invoice 30 days by default).",
        );
      }
    }
    // A token already in the past is LOOKUP ONLY: nothing is signed, and a miss never means "nothing was committed".
    const lookupOnly = token !== undefined && token <= now;
    const base = token === undefined ? now : token - LEDGER_TX_TTL_MS;
    const expires = invoiceExpiry(now, base, o.expiresAt, o.expiresIn, lookupOnly);

    let explicit: WalletView | null = null;
    let chain = o.chain;
    if (o.walletId !== undefined) {
      explicit = await this.walletFromLedger(o.walletId, token !== undefined);
      const alias = aliasOf(explicit.network);
      if (!alias) throw fail('VALIDATION', `wallet ${o.walletId} is on '${explicit.network}', a network this build does not know.`);
      if (chain !== undefined && chainAliasOrThrow(chain) !== alias) {
        throw fail('VALIDATION', `wallet ${o.walletId} is on ${alias}, not ${chainAliasOrThrow(chain)}.`);
      }
      chain = alias;
    }
    const alias = chainAliasOrThrow(chain!);
    const cfg = {...chainConfig(alias), alias};
    const tenancyRule = o.tenancyInvoice ?? 'allow';
    if (tenancyRule !== 'allow' && tenancyRule !== 'refuse') throw fail('VALIDATION', "tenancyInvoice must be 'allow' or 'refuse'.");
    const [tokenKey, decimals, symbol] = await this.invoiceAsset(cfg, o.currency ?? 'native');
    let askedRaw: string;
    try {
      askedRaw = toRawAmount(o.amount, decimals);
    } catch (error) {
      throw fail('VALIDATION', `createInvoice: ${error instanceof Error ? error.message : String(error)}`, error);
    }
    if (!/^[1-9][0-9]{0,29}$/.test(askedRaw)) throw fail('VALIDATION', 'createInvoice: the amount must be at least one smallest unit and fit 30 digits.');
    const minimumProblem = ledgerInvoiceMinimumProblem(cfg, tokenKey, symbol, decimals, askedRaw);
    if (minimumProblem) throw fail('VALIDATION', minimumProblem);

    const ctx: CallContext = {
      contract,
      cfg,
      tokenKey,
      decimals,
      askedRaw,
      expires,
      nextFreeMode: mode === 'nextFree',
      fixedExpireAt: token,
      display: {name: o.name, description: o.description, reference: o.reference, callbackUrl: o.callbackUrl},
      tenancy: null,
      signedAny: false,
    };
    // A tenancy member's invoice carries the tenancy's fees. Read just before signing: without a token now (before a
    // wallet is claimed); with a token only after the retry scan missed, so a first call's invoice is found whatever
    // the tenancy's rule says now (nothing is signed on the lookup-only path).
    const resolveTenancy = async () => {
      ctx.tenancy = await this.memberTenancy(cfg, tokenKey, token ?? Date.now() + LEDGER_TX_TTL_MS);
      if (ctx.tenancy && tenancyRule === 'refuse') {
        throw fail(
          'VALIDATION',
          `This identity belongs to tenancy ${ctx.tenancy.id}, so its invoice would carry the tenancy's fees, and this caller asked for a hub invoice only (tenancyInvoice: 'refuse'). Nothing was signed.`,
        );
      }
    };
    if (token === undefined) await resolveTenancy();

    // Wallets to try, in order: the named one, or the account's own on this chain, or (none usable) one claimed.
    const claimedIds: string[] = [];
    const claimWallet = async (): Promise<Wallet> => {
      const wallet = await host.createWallet(alias, keyMethod);
      claimedIds.push(wallet.id);
      return wallet;
    };
    try {
      let claimed = false;
      type Candidate = {view: WalletView} | {listed: Wallet};
      let queue: Candidate[];
      if (explicit) queue = [{view: explicit}];
      else if (o.newWallet) {
        queue = [{view: await this.walletView(await claimWallet(), cfg, true)}];
        claimed = true;
      } else {
        // Listed only: each wallet's ledger state is read when it is tried.
        queue = (await host.listWallets()).filter((w) => w.chain === alias && w.keyMethod === keyMethod).map((w) => ({listed: w}));
        if (queue.length === 0 && token !== undefined) throw noUsableWallet(null);
      }
      const views = new Map<string, WalletView>();
      const viewOf = async (c: Candidate): Promise<WalletView> => {
        if ('view' in c) return c.view;
        let v = views.get(c.listed.id);
        if (!v) {
          v = await this.walletView(c.listed, cfg);
          views.set(c.listed.id, v);
        }
        return v;
      };

      if (token !== undefined) {
        // A retry: before anything is signed, look for this call's own earlier create on EVERY candidate wallet,
        // lazily, stopping at the first hit.
        let reused: string | null = null;
        for (const c of queue) {
          const candidate = await viewOf(c);
          if (candidate.problem && candidate.state) continue; // a wallet the ledger does not bind to this identity holds none of ours
          if (!candidate.state) {
            throw fail('OUTCOME_UNKNOWN', `A retry could not read wallet ${candidate.id} to see whether the first call's invoice exists. Nothing was signed; try again.`);
          }
          const {hit, conflict} = await this.priorInvoice(candidate.state, candidate.id, ctx, true);
          if (conflict !== null && reused === null) reused = conflict;
          if (hit) return this.finishInvoice(ctx, candidate, hit.invoiceId, hit.umid, hit.amount, hit.amount !== askedRaw);
        }
        if (reused !== null) {
          throw fail(
            'VALIDATION',
            `This fixedExpireAt is already used by another invoice request (${reused}, not ${askedRaw}). A retry token must be unique per logical request: use a new one (add random milliseconds, never a bare timestamp). Nothing was signed.`,
          );
        }
      }
      if (lookupOnly) {
        const safeAt = token! + LATE_COMMIT_WINDOW_MS + CLOCK_SKEW_MARGIN_MS;
        if (Date.now() >= safeAt) {
          throw fail(
            'NOT_FOUND',
            'No OPEN invoice exists under this retry token. The invoice may never have been created, or it may have been created and since paid, cancelled or expired, which the open-invoice index cannot show. Check listInvoices (and your payments) before creating another with a new fixedExpireAt. Nothing was signed.',
          );
        }
        throw fail(
          'OUTCOME_UNKNOWN',
          `No open invoice was found under this retry token yet, but it passed less than 25 minutes ago and a node that timed out may still commit it, so the create may or may not exist. Nothing was signed. Look again with the same fixedExpireAt after ${safeAt} (ms since the epoch), then check listInvoices before creating another.`,
        );
      }
      if (token !== undefined) await resolveTenancy();
      let last: VarnirError | null = null;
      let anyUnreadable = false;
      for (;;) {
        for (const c of queue) {
          const candidate = await viewOf(c);
          if (candidate.unreadable) anyUnreadable = true;
          const problem = candidate.problem ?? invoiceWalletProblem(candidate.state, ctx.tenancy?.id ?? null);
          if (problem !== null) {
            last = fail('CONTRACT_REJECTED', `wallet ${candidate.id} cannot take an invoice: ${problem}`);
            continue;
          }
          try {
            return await this.createInvoiceOn(ctx, candidate);
          } catch (e) {
            if (e instanceof TryNextWallet) last = e.error;
            else throw e;
          }
        }
        if (explicit || claimed) throw last ?? fail('CONTRACT_REJECTED', 'no wallet could take the invoice.');
        if (anyUnreadable) {
          // A transient read outage is not "unusable": claiming now would burn the plan's wallet allowance.
          throw fail('NODE_UNREACHABLE', `A wallet of this account could not be read from the ledger nodes, so no wallet was claimed. ${signedNote(ctx)} Try again.`);
        }
        // A retry never claims: the first call may have claimed a wallet the (asynchronous) wallet list does not show yet.
        if (token !== undefined) throw noUsableWallet(ctx);
        // Every wallet of the account on this chain is full or unusable: one fresh address, then it is a wallet like the others.
        queue = [{view: await this.walletView(await claimWallet(), cfg, true, ctx)}];
        claimed = true;
      }
    } catch (error) {
      // This call claimed a wallet: say which, so the caller can look at it (and pass it as walletId).
      if (error instanceof VarnirError && claimedIds.length > 0 && error.walletId === undefined) error.walletId = claimedIds[claimedIds.length - 1];
      throw error;
    }
  }

  /** Sign and send the `create` for one wallet, following clashes; throws TryNextWallet for a refusal another wallet could avoid. */
  private async createInvoiceOn(ctx: CallContext, wallet: WalletView): Promise<VarnirInvoice> {
    const {cfg, tokenKey, askedRaw, fixedExpireAt} = ctx;
    let state: Rec | null = wallet.state;
    let amountRaw = askedRaw;
    let adjusted = false;

    const unknown = (message: string, cause?: unknown): VarnirError => {
      const advice =
        fixedExpireAt === undefined
          ? "This call had no fixedExpireAt, so it cannot be retried by lookup: check listInvoices() and this wallet's open invoices for one at this amount before creating another. (A call that may need a retry should pass fixedExpireAt from the start.) "
          : 'Call createInvoice again with the same arguments and the same fixedExpireAt to find it. ';
      return fail('OUTCOME_UNKNOWN', 'An invoice create may have committed. Nothing was signed again. Do not create it again. ' + advice + message, cause);
    };
    // Our own earlier create on this wallet, from a FRESH read (null if absent); OUTCOME_UNKNOWN when unreadable.
    const lookupFresh = async (error: unknown) => {
      const fresh = (await this.invoiceRead([wallet.id])).get(wallet.id)!;
      if (!fresh.doc) throw unknown('The wallet could not be read to check.', error);
      return (await this.priorInvoice(fresh.doc, wallet.id, ctx, false)).hit;
    };

    // A tenancy create is tag-free (no tenancy hint: the ledger finds the tenancy from this identity's membership record,
    // and the terms are signed in invoice.fees). An older Varnir.Invoices refuses that shape cleanly, as its first check
    // ("invoice.fees is not a field"): this call then signs the tagged member-signed shape both take, and so does every
    // later create of this client (review I2: the older contract is not asked again; the new one takes the tagged shape).
    let tagFree = this.tagFreeCreate;
    // Review L3: once a tag-free create was refused, a mixed-version ledger (during the deploy) may still have committed
    // it on the nodes that run the new contract. Every later clash in this call is checked against our own invoice first.
    let mayHaveGhost = false;
    for (let attempt = 0; attempt < LedgerInvoices.createAttempts; attempt++) {
      let free = state ? nextFreeInvoiceAmount(state, cfg.ledgerCode, tokenKey, amountRaw, Date.now()) : null;
      if (free !== null) {
        if (free.length > MAX_AMOUNT_DIGITS) throw nextAmountTooLong(ctx);
        if (!ctx.nextFreeMode) throw amountTakenError(amountRaw, free);
        amountRaw = free;
        adjusted = true;
      }
      const tenancy = ctx.tenancy;
      const tx = buildInvoiceCreate({
        namespace: this.host.config.namespace,
        contract: ctx.contract,
        creator: this.host.identity,
        wallet: wallet.id,
        network: cfg.ledgerCode,
        token: tokenKey,
        amount: amountRaw,
        expires: ctx.expires,
        ...(tenancy ? {tenant: {id: tenancy.id, version: tenancy.version, shardId: tenancy.shardId, fees: tenancy.fees, memberSigned: true, tagFree}} : {}),
        ...(fixedExpireAt !== undefined ? {expireAt: fixedExpireAt} : {}),
      });
      // The older contract reads the master with the tagged shape, so a lapsed shard copy never holds the invoice back.
      if (tenancy && !tagFree) tx.$r = {tenant: tenancy.id};
      const entry = this.host.sign(tx);
      ctx.signedAny = true;
      let response: LedgerResponse;
      try {
        response = await this.host.send(entry, tenancy?.id);
      } catch (error) {
        if (!(error instanceof VarnirError)) throw error;
        const message = error.message ?? '';
        if (error instanceof LedgerRejection && error.afterTransportFailure) {
          // ANY refusal after a node failed to answer: that node may have committed this create.
          if (fixedExpireAt !== undefined) {
            const hit = await lookupFresh(error);
            if (hit) return this.finishInvoice(ctx, wallet, hit.invoiceId, hit.umid, hit.amount, hit.amount !== askedRaw);
            // These exact bytes are on the ledger: their umid names the invoice (open, or settled since).
            if (/Transaction Exists/.test(message)) return this.invoiceOfEntry(ctx, wallet, entry, error, unknown);
          }
          throw unknown('The ledger said: ' + message, error);
        }
        if (/Transaction Exists/.test(message)) {
          // A clean "already on the ledger": these exact bytes (a rebuilt identical create: classical keys at any build,
          // every key at build 51103 or more) were committed before, by the first call of this token. Never a plain
          // refusal: with the token, find that invoice; without it, nothing can be matched.
          if (fixedExpireAt === undefined) throw unknown('The ledger said: ' + message, error);
          const hit = await lookupFresh(error);
          if (hit) return this.finishInvoice(ctx, wallet, hit.invoiceId, hit.umid, hit.amount, hit.amount !== askedRaw);
          return this.invoiceOfEntry(ctx, wallet, entry, error, unknown);
        }
        if (tenancy && tagFree && OLDER_INVOICES_CONTRACT.test(message)) {
          // A clean refusal (not after a transport failure, not "Transaction Exists": both handled above). Review L3: in a
          // mixed-version window the tag-free create may still have committed, so look for our own invoice (the same
          // wallet, asset and exact expiry) before signing anything else. Then sign the tagged shape; this does not count
          // as one of the clash attempts.
          const hit = await lookupFresh(error);
          if (hit) return this.finishInvoice(ctx, wallet, hit.invoiceId, hit.umid, hit.amount, hit.amount !== askedRaw);
          tagFree = false;
          this.tagFreeCreate = false;
          mayHaveGhost = true;
          attempt--;
          continue;
        }
        // The REFUSAL KIND is read from the message; the number in it is never trusted (a single node named it).
        const taken = AMOUNT_TAKEN_KIND.test(message);
        if (taken && (fixedExpireAt !== undefined || mayHaveGhost)) {
          // A clean clash on a retry may be our own lost commit (or, after the fallback, the tag-free create committed
          // late): check, with a fresh read, before following it.
          const hit = await lookupFresh(error);
          if (hit) return this.finishInvoice(ctx, wallet, hit.invoiceId, hit.umid, hit.amount, hit.amount !== askedRaw);
        }
        if (taken) {
          free = await this.localNextFree(wallet.id, ctx, amountRaw, error);
          if (!ctx.nextFreeMode) throw amountTakenError(amountRaw, free, error);
          amountRaw = free;
          adjusted = true;
          state = null;
          continue;
        }
        if (message.includes('INVOICE_WALLET_FULL') || message.includes("carries its tenancy's deposit fee") || WALLET_REFUSAL.test(message)) {
          throw new TryNextWallet(error);
        }
        if (message.includes('this tenancy approves each invoice') || message.includes("needs a live tenancy key's signature") || message.includes('does not allow member-signed invoices')) {
          throw fail(
            'CONTRACT_REJECTED',
            "This identity belongs to a tenancy that does not allow member-signed invoices, so the ledger refused the invoice: ask the tenancy to allow member-signed invoices. The ledger said: " +
              message,
            error,
          );
        }
        if (message.includes('belongs to a tenancy')) {
          // The ledger read a membership this client did not (a hub create from a member): nothing about the tenancy's rule.
          throw fail('CONTRACT_REJECTED', 'The ledger counts this identity as a tenancy member, so it refused the invoice: try again. The ledger said: ' + message, error);
        }
        if (message.includes('own owner key')) throw fail('NOT_OWNER', message, error);
        if (fixedExpireAt === undefined && error.code === 'NODE_UNREACHABLE') {
          // Every node failed on submit and there is no retry token: the create MAY have landed on one of them, and
          // "call again" in nextFree mode would create a duplicate at the next amount.
          throw unknown('Every ledger node failed to answer the submit: ' + message, error);
        }
        throw error;
      }
      const umid = isObj(response) && typeof response.$umid === 'string' && response.$umid ? response.$umid : null;
      if (!umid) {
        throw fail(
          'OUTCOME_UNKNOWN',
          "The ledger accepted the invoice create but returned no transaction id to track it by. It may exist: look at the wallet's open invoices before trying again.",
        );
      }
      return this.finishInvoice(ctx, wallet, invoiceIdOf(umid), umid, amountRaw, adjusted);
    }
    throw fail('CONTRACT_REJECTED', `the amount was still taken after ${LedgerInvoices.createAttempts} tries: another invoice keeps filling the free amounts on this wallet.`);
  }

  /**
   * The invoice a "Transaction Exists" create made: the entry's umid (either build rule), its invoice stream read with the
   * agreed read. Ours and open: returned (and registered). Ours and paid, cancelled or expired: ALREADY_SETTLED with
   * its id (a new invoice needs a new fixedExpireAt). Anything else (absent, unreadable, not ours): OUTCOME_UNKNOWN.
   */
  private async invoiceOfEntry(
    ctx: CallContext,
    wallet: WalletView,
    entry: {$sigs: Record<string, string>; $tx: Rec},
    error: VarnirError,
    unknown: (message: string, cause?: unknown) => VarnirError,
  ): Promise<VarnirInvoice> {
    const umids = entryUmidCandidates(entry);
    const ids = umids.map((u) => invoiceIdOf(u));
    const reads = await this.invoiceRead(ids);
    for (let i = 0; i < ids.length; i++) {
      const doc = reads.get(ids[i]!)!.doc;
      if (!doc || doc.kind !== 'varnir.invoice' || doc.creator !== this.host.identity || doc.wallet !== wallet.id) continue;
      if (doc.state === 'open' && typeof doc.amount === 'string' && /^[0-9]{1,40}$/.test(doc.amount)) {
        return this.finishInvoice(ctx, wallet, ids[i]!, umids[i]!, doc.amount, doc.amount !== ctx.askedRaw);
      }
      if (['paid', 'cancelled', 'expired'].includes(doc.state)) {
        const settled = fail(
          'ALREADY_SETTLED',
          `This fixedExpireAt already made invoice ${ids[i]}, which is ${String(doc.state)} now. The ledger refused the identical create again (Transaction Exists), so nothing new was committed. A new invoice for a new order needs a new fixedExpireAt.`,
          error,
        );
        settled.invoiceId = ids[i]!;
        throw settled;
      }
    }
    throw unknown('The ledger said the create exists (' + error.message + '), but its invoice could not be read as this call\'s.', error);
  }

  /**
   * `{hit, conflict}`. `hit` is an invoice THIS identity made on this wallet for this network and token with exactly this
   * expiry and an acceptable amount. ONE rule, no amount in it: every open entry for this network and token whose index
   * `expires` equals the token-derived expiry is read and must match on kind, state open, creator, wallet, network,
   * token and expiry. An entry that cannot be read is an unknown outcome, never "not ours". `conflict` names the first
   * entry whose amount cannot be this request's, for the caller to report as token reuse only when nothing matched.
   */
  private async priorInvoice(state: Rec, walletId: string, ctx: CallContext, preSign: boolean) {
    const prefix = invoiceIndexKey(ctx.cfg.ledgerCode, ctx.tokenKey, '');
    let conflict: string | null = null;
    for (const entry of openInvoicesOf(state, Date.now())) {
      if (!entry.key.startsWith(prefix) || entry.expires !== ctx.expires) continue;
      const read = (await this.invoiceRead([entry.invoiceId])).get(entry.invoiceId)!;
      const doc = read.doc;
      if (!doc) {
        throw fail(
          'OUTCOME_UNKNOWN',
          `Invoice ${entry.invoiceId} on the wallet could not be read (${read.why || 'not found'}), so whether it is this call's own earlier invoice is unknown.` +
            (preSign ? ' Nothing was signed.' : ' Do not create it again.'),
        );
      }
      if (
        doc.kind === 'varnir.invoice' &&
        doc.state === 'open' &&
        doc.creator === this.host.identity &&
        doc.wallet === walletId &&
        doc.network === ctx.cfg.ledgerCode &&
        doc.token === invoiceToken(ctx.tokenKey) &&
        doc.expires === ctx.expires &&
        typeof doc.amount === 'string' &&
        /^[0-9]{1,40}$/.test(doc.amount)
      ) {
        // An adjustment only ever goes UP (nextFree) and never happens in refuse mode.
        const got = BigInt(doc.amount);
        const asked = BigInt(ctx.askedRaw);
        if (got !== asked && !(ctx.nextFreeMode && got > asked)) {
          if (conflict === null) conflict = `invoice ${entry.invoiceId}, amount ${doc.amount}`;
          continue;
        }
        return {hit: {invoiceId: entry.invoiceId, umid: typeof doc.umid === 'string' ? doc.umid : null, amount: doc.amount as string}, conflict};
      }
    }
    return {hit: null, conflict};
  }

  /** The result for a committed invoice, with the display copy registered (a refusal there returns it unregistered). */
  private async finishInvoice(ctx: CallContext, wallet: WalletView, invoiceId: string, umid: string | null, amountRaw: string, adjusted: boolean): Promise<VarnirInvoice> {
    const baseUrl = this.host.config.apiBaseUrl.replace(/\/+$/, '');
    const invoice: VarnirInvoice = {
      id: invoiceId,
      path: `/pay/${invoiceId}`,
      url: `${baseUrl}/pay/${invoiceId}`,
      wallets: [wallet.wallet],
      address: wallet.address ?? undefined,
      chain: ctx.cfg.alias,
      token: ctx.tokenKey,
      amount: fromRawAmount(amountRaw, ctx.decimals),
      rawAmount: amountRaw,
      amountAdjusted: adjusted,
      walletId: wallet.id,
      expiresAt: ctx.expires,
      umid,
      registered: true,
      ...(ctx.tenancy ? {tenant: {id: ctx.tenancy.id, shardId: ctx.tenancy.shardId, fees: ctx.tenancy.fees}} : {}),
    };
    let shown: unknown;
    try {
      shown = await this.registerInvoice(invoiceId, ctx.display);
    } catch (error) {
      // The invoice exists and is payable. Throwing here would hide its id and invite a second create.
      if (error instanceof VarnirError) return {...invoice, registered: false, registrationError: error.message};
      throw error;
    }
    const path = isObj(shown) ? shown.url : undefined;
    if (typeof path === 'string' && path) return {...invoice, path, url: `${baseUrl}${path}`};
    return invoice;
  }

  /**
   * The next free amount, computed HERE from a fresh agreed read with nextFreeInvoiceAmount (never the number a node
   * wrote). Accepted only if strictly above `currentRaw` and at most 50 above the asked amount; otherwise the clash
   * is thrown WITHOUT a next amount.
   */
  private async localNextFree(walletId: string, ctx: CallContext, currentRaw: string, error: unknown): Promise<string> {
    const fresh = (await this.invoiceRead([walletId])).get(walletId)!;
    const free = fresh.doc ? nextFreeInvoiceAmount(fresh.doc, ctx.cfg.ledgerCode, ctx.tokenKey, currentRaw, Date.now()) : null;
    if (free !== null && free.length > MAX_AMOUNT_DIGITS) throw nextAmountTooLong(ctx);
    if (free === null || !(BigInt(currentRaw) < BigInt(free) && BigInt(free) <= BigInt(ctx.askedRaw) + NEXT_FREE_MAX_STEPS)) {
      throw fail(
        'CONTRACT_REJECTED',
        "This amount is taken on the wallet, but the next free amount could not be worked out from an agreed read of it (the ledger node's own figure is not followed). Nothing was adjusted; use another amount or wallet.",
        error,
      );
    }
    return free;
  }

  // ── register, cancel ───────────────────────────────────────────────────

  /**
   * Save the scanner's display copy of a ledger invoice this identity created (`POST /api/invoices` with
   * `ledgerInvoiceId`). Retried while the scanner has not yet seen a just-created invoice. Safe to call again after a
   * refusal (a reference already in use, a bad callback URL).
   */
  async registerInvoice(invoiceId: string, options: RegisterInvoiceOptions): Promise<Record<string, unknown>> {
    const body: Rec = {owner: this.host.identity, ledgerInvoiceId: invoiceId, name: options?.name};
    if (options?.description !== undefined && options.description !== null) body.description = options.description;
    if (options?.reference !== undefined && options.reference !== null) body.reference = options.reference;
    if (options?.callbackUrl !== undefined && options.callbackUrl !== null) body.callbackUrl = options.callbackUrl;
    for (let attempt = 0; ; attempt++) {
      try {
        // Re-signed on every attempt: the signature covers a timestamp.
        const response = await this.host.apiPost('/api/invoices', 'POST /api/invoices', body);
        return isObj(response) ? response : {};
      } catch (error) {
        if (!(error instanceof VarnirError) || attempt >= LedgerInvoices.registerRetries || !REGISTER_LAG.test(error.message ?? '')) throw error;
        await sleep(LedgerInvoices.registerRetryDelayMs);
      }
    }
  }

  /**
   * Cancel an open ledger invoice this identity created (Varnir.Invoices `cancel`). NOT_FOUND (no such invoice, by an
   * agreed absence), NOT_OWNER (another identity made it), ALREADY_SETTLED (paid, cancelled or expired already). A
   * refusal after a node that timed out re-reads the invoice: cancelled by us is done, anything else OUTCOME_UNKNOWN.
   */
  async cancelInvoice(invoiceId: string, options: {fixedExpireAt?: number} = {}): Promise<VarnirInvoiceCancel> {
    const contract = this.invoicesContract();
    if (typeof invoiceId !== 'string' || !HEX64.test(invoiceId)) throw fail('VALIDATION', 'cancelInvoice: the invoice id is 64 hex characters.');
    this.requireInvoiceQuorum('cancelInvoice');
    if (!this.host.hasOwnerKey()) throw fail('NOT_OWNER', "Only the identity's own owner key may cancel an invoice on the ledger: this client was built with an API key only.");
    const at = options.fixedExpireAt;
    if (at !== undefined && (!Number.isSafeInteger(at) || at <= Date.now() || at > Date.now() + MAX_TOKEN_AHEAD_MS)) {
      throw fail('VALIDATION', "cancelInvoice: fixedExpireAt is the cancel's own expiry (ms): in the future, at most 30 minutes ahead.");
    }
    const read = (await this.invoiceRead([invoiceId])).get(invoiceId)!;
    const doc = read.doc;
    if (!doc) {
      if (notFoundRead(read.why)) throw fail('NOT_FOUND', `invoice ${invoiceId} is not on the ledger (${read.why}).`);
      // A failed read is never "not found": the invoice may be open and payable.
      throw fail('NODE_UNREACHABLE', `invoice ${invoiceId} could not be read from the ledger nodes (${read.why || 'no answer'}). Nothing was signed. Try again.`);
    }
    if (doc.kind !== 'varnir.invoice') throw fail('NOT_FOUND', `${invoiceId} is not an invoice.`);
    if (doc.creator !== this.host.identity) throw fail('NOT_OWNER', 'only the identity that created an invoice may cancel it.');
    if (doc.state !== 'open') throw fail('ALREADY_SETTLED', `this invoice is ${String(doc.state)}, not open.`);
    const wallet = doc.wallet;
    if (typeof wallet !== 'string' || !HEX64.test(wallet)) throw fail('NOT_FOUND', 'the invoice names no wallet.');
    const tx = buildInvoiceCancel({
      namespace: this.host.config.namespace,
      contract,
      creator: this.host.identity,
      invoice: invoiceId,
      wallet,
      ...(options.fixedExpireAt !== undefined ? {expireAt: options.fixedExpireAt} : {}),
    });
    let response: LedgerResponse;
    try {
      response = await this.host.send(this.host.sign(tx));
    } catch (error) {
      if (!(error instanceof LedgerRejection && error.afterTransportFailure)) throw error;
      const fresh = (await this.invoiceRead([invoiceId])).get(invoiceId)!.doc;
      if (fresh && fresh.state === 'cancelled' && fresh.creator === this.host.identity) {
        return {id: invoiceId, umid: typeof fresh.closedUmid === 'string' ? fresh.closedUmid : null};
      }
      if (fresh && ['paid', 'expired', 'cancelled'].includes(fresh.state)) throw fail('ALREADY_SETTLED', `this invoice is ${String(fresh.state)}, not open.`, error);
      throw fail('OUTCOME_UNKNOWN', 'A cancel may have committed: a node did not answer and the next refused it. Read the invoice before trying again. The ledger said: ' + error.message, error);
    }
    const umid = isObj(response) && typeof response.$umid === 'string' && response.$umid ? response.$umid : null;
    return {id: invoiceId, umid};
  }

  /**
   * Pay an open ledger invoice, hub or tenancy, from this identity's balance (Varnir.CryptoTransfer `payinvoice`).
   * Everything the ledger signs is read from agreed ledger nodes first and refused before signing when it cannot be
   * paid: NOT_FOUND, ALREADY_SETTLED (not open, expired, or already paid), VALIDATION (self-pay, a held payment already
   * reserves it), INSUFFICIENT_BALANCE (below the amount, plus the payer's own tenancy fee when tagged).
   *
   * A tenancy invoice names its creator's shard (`$o.invoiceTenant`, worked out as the ledger proves it), and is refused
   * with the retryable NODE_UNREACHABLE when that shard cannot be worked out now or the tenancy cannot price the payment
   * (its fee config copy unusable, or no invoice.service credit price): the ledger would refuse it too, and a ledger
   * payment cannot wait.
   *
   * A tenancy MEMBER always pays tagged (decisions 2026-11-29 Q1, Q2): automatically for a member of the invoice's own
   * tenancy, otherwise only with `tenant: {id}` naming its tenancy (VALIDATION without it). A tenancy that signs every
   * transfer itself (signing live) is TENANT_NEEDS_GATEWAY (Q5); a revoked membership of a named tenancy is
   * TENANT_NOT_MEMBER (there is no membership lease: `tm.expires` is not read). A payment that names a tenancy and would need a co-signer's or the
   * treasury's approval, or a tagged one from a key with a spending policy, is VALIDATION (Q4).
   *
   * The switch `payInvoice.enabled` is the ledger's: while it is off the ledger refuses. A lost reply re-reads the
   * invoice: paid by this identity is ALREADY_SETTLED, anything else OUTCOME_UNKNOWN. The caller reads
   * `held`/`proposal` off the response.
   */
  async payInvoice(
    invoiceId: string,
    options: PayInvoiceOptions = {},
  ): Promise<{invoiceId: string; umid: string; response: LedgerResponse; serviceFee: string; payerFee: string; shardIds: {invoice?: string; payer?: string}}> {
    const host = this.host;
    // Everything up to signing: any VarnirError raised here is marked `beforeSigning` by where it was raised (never by
    // its text, which may quote a node's read failure).
    let prepared: Awaited<ReturnType<LedgerInvoices['preparePayInvoice']>>;
    try {
      if (options.maxPayerFee !== undefined && (typeof options.maxPayerFee !== 'string' || !/^(0|[1-9][0-9]*)$/.test(options.maxPayerFee))) {
        throw fail('VALIDATION', 'payInvoice: maxPayerFee is a whole number of smallest units, as a string.');
      }
      prepared = await this.preparePayInvoice(invoiceId, options, {key: 'own'});
      // Display = sign (a wallet window's approval): the payer's own tenancy fee is quoted from the tenancy's current rule
      // when the payment is built, so a rise since the approval was shown is refused here, before signing.
      if (options.maxPayerFee !== undefined && BigInt(prepared.payerFee) > BigInt(options.maxPayerFee)) {
        throw fail(
          'PRICE_TOO_HIGH',
          `This identity's tenancy fee for the payment is now ${prepared.payerFee}, above the ${options.maxPayerFee} it was approved with (the tenancy changed its rule). Nothing was signed. Look at the payment again.`,
        );
      }
    } catch (error) {
      if (error instanceof VarnirError && !(error instanceof LedgerRejection)) (error as {beforeSigning?: true}).beforeSigning = true;
      throw error;
    }
    const {tx, entryLabel, serviceFee, payerFee, shardIds} = prepared;
    let response: LedgerResponse;
    try {
      response = await host.send(host.sign(tx), entryLabel);
    } catch (error) {
      if (!(error instanceof LedgerRejection && error.afterTransportFailure)) throw error;
      const fresh = (await this.invoiceRead([invoiceId])).get(invoiceId)!.doc;
      if (fresh && fresh.state === 'paid' && fresh.paidBy === host.identity) {
        throw fail('ALREADY_SETTLED', 'this invoice was paid by this identity.', error);
      }
      throw fail('OUTCOME_UNKNOWN', 'A payment may have committed: a node did not answer and the next refused it. Read the invoice before paying again. The ledger said: ' + error.message, error);
    }
    const umid = isObj(response) && typeof response.$umid === 'string' && response.$umid ? response.$umid : null;
    if (!umid) throw fail('OUTCOME_UNKNOWN', 'The ledger accepted the payment but returned no transaction id to track it by.');
    return {invoiceId, umid, response, serviceFee, payerFee, shardIds};
  }

  /**
   * What payInvoice would sign, without signing anything or needing the owner key: the same agreed reads and the same
   * refusals, thrown the same way (a wallet window shows them before its approval opens, so the preview and the payment
   * agree). The key and approval check (decision Q4) runs only when `publicKeyHex` names the key that will sign (its
   * listing is read); payInvoice runs it again before signing either way. `expireAt` is the payment's `$expire` the
   * lease and the shard copy are judged at, default now + 3 minutes. The fees are quoted now: pass the shown `payerFee`
   * to payInvoice as `maxPayerFee` so a rise in between is refused before signing.
   */
  async quotePayInvoice(invoiceId: string, options: QuotePayInvoiceOptions = {}): Promise<VarnirInvoicePayQuote> {
    if (options.publicKeyHex !== undefined && (typeof options.publicKeyHex !== 'string' || !options.publicKeyHex)) {
      throw fail('VALIDATION', 'quotePayInvoice: publicKeyHex is the signing key, as hex.');
    }
    const q = await this.preparePayInvoice(invoiceId, options, options.publicKeyHex === undefined ? {key: 'skip'} : {key: options.publicKeyHex});
    const {fields} = q;
    return {
      invoiceId,
      kind: fields.kind,
      network: fields.network,
      token: fields.token,
      amount: fields.amount,
      creator: fields.creator,
      wallet: fields.wallet,
      invoiceTenantId: fields.kind === 'tenancy' ? fields.tenantId : null,
      payerTenantId: q.payerTenantId,
      serviceFee: q.serviceFee,
      payerFee: q.payerFee,
      shardIds: q.shardIds,
      keyChecked: options.publicKeyHex !== undefined,
    };
  }

  /**
   * payInvoice's reads, checks and build, everything before signing (payInvoice and quotePayInvoice share it). `key`:
   * 'own' checks this client's signing key (decision Q4), a public key checks that key's listing, 'skip' leaves the
   * check to payInvoice.
   */
  private async preparePayInvoice(
    invoiceId: string,
    options: PayInvoiceOptions,
    check: {key: 'own' | 'skip' | string},
  ): Promise<{fields: PayInvoiceFields; tx: Rec; entryLabel: string | undefined; serviceFee: string; payerFee: string; payerTenantId: string | null; shardIds: {invoice?: string; payer?: string}}> {
    const host = this.host;
    const transfer = host.config.contracts.cryptoTransfer;
    if (typeof invoiceId !== 'string' || !HEX64.test(invoiceId)) throw fail('VALIDATION', 'payInvoice: the invoice id is 64 hex characters.');
    const named = options.tenant === undefined ? null : options.tenant?.id;
    if (named !== null && (typeof named !== 'string' || !HEX64.test(named))) throw fail('VALIDATION', "payInvoice: tenant.id is the tenancy master's 64-hex stream id.");
    if (options.expireAt !== undefined && !Number.isSafeInteger(options.expireAt)) throw fail('VALIDATION', 'payInvoice: expireAt is a time in ms.');
    if (options.asMember !== undefined && options.asMember !== 'allow' && options.asMember !== 'refuse') throw fail('VALIDATION', "payInvoice: asMember must be 'allow' or 'refuse'.");
    this.requireInvoiceQuorum('payInvoice');
    if (check.key === 'own' && !host.hasOwnerKey()) throw fail('NOT_OWNER', "Only the identity's own owner key may pay an invoice from its balance: this client was built with an API key only.");
    const reads = await this.invoiceRead([invoiceId, host.identity]);
    const read = reads.get(invoiceId)!;
    const doc = read.doc;
    if (!doc) {
      if (notFoundRead(read.why)) throw fail('NOT_FOUND', `invoice ${invoiceId} is not on the ledger (${read.why}).`);
      throw fail('NODE_UNREACHABLE', `invoice ${invoiceId} could not be read from the ledger nodes (${read.why || 'no answer'}). Nothing was signed. Try again.`);
    }
    const now = Date.now();
    const problem = payInvoiceDocProblem(invoiceId, host.identity, doc, now, {tenancy: true});
    if (problem.error) throw fail(problem.error.code as any, problem.error.message);
    const fields = problem.fields;
    const {wallet, creator, network, token, amount} = fields;
    const payerDoc = reads.get(host.identity)!.doc;
    // The wallet's index must list this invoice, unreserved: otherwise the ledger refuses (a held payment is in flight).
    const walletDoc = (await this.invoiceRead([wallet])).get(wallet)!.doc;
    const fundsProblem = payInvoiceFundsProblem(invoiceId, fields, walletDoc, payerDoc);
    if (fundsProblem) throw fail(fundsProblem.code as any, fundsProblem.message);
    const expireAt = options.expireAt ?? now + LEDGER_TX_TTL_MS;

    // The payer's tenancy (Q1, Q2): a member always pays tagged. `at`: the latest the payment can reach the ledger.
    const at = Math.max(now, expireAt);
    if (options.asMember === 'refuse') {
      const here = payInvoiceMemberHereProblem(payerDoc, at);
      if (here) throw fail(here.code as any, here.message);
    }
    let who = payInvoicePayerTenancy(doc, host.identity, payerDoc, at, named);
    if (who.lookup !== undefined) {
      const r = (await this.invoiceRead([who.lookup])).get(who.lookup)!;
      if (!r.doc && !notFoundRead(r.why)) {
        throw fail('NODE_UNREACHABLE', `The tenancy ${who.lookup} this identity's membership record names could not be read from the ledger nodes (${r.why || 'no answer'}). Nothing was signed. Try again.`);
      }
      who = payInvoicePayerTenancy(doc, host.identity, payerDoc, at, named, r.doc);
    }
    if (who.error) throw fail(who.error.code as any, who.error.message);
    let member: {tenantId: string; master: Rec; parent?: Rec} | null = null;
    if (who.tenantId) {
      const master = await this.tenancyMaster(who.tenantId);
      const tm = payerDoc && isObj(payerDoc.tm) ? payerDoc.tm : null;
      const revokedBefore = Number.isSafeInteger(master.revokedBefore) ? master.revokedBefore : 0;
      // A member of the invoice's own tenancy whose record that tenancy has revoked is no member: it pays untagged.
      // A named tenancy is checked in full when the payment is built (TENANT_NOT_MEMBER).
      if (who.named || (tm && Number.isSafeInteger(tm.issued) && tm.issued > revokedBefore)) {
        if (master.suspended) throw fail('CONTRACT_REJECTED', suspendedMessage(who.tenantId));
        let mode: 'live' | 'membership';
        try {
          mode = signingMode(master);
        } catch (e) {
          throw fail('VALIDATION', `${e instanceof Error ? e.message : String(e)}. Nothing was signed.`);
        }
        if (mode !== 'membership') {
          throw fail(
            'TENANT_NEEDS_GATEWAY',
            `This identity belongs to tenancy ${who.tenantId}, which signs every transfer itself (signing live): a tagged invoice payment needs that tenancy's own signature, and its gateway cannot pay invoices, so this invoice cannot be paid from the balance. Pay its address on L1. Nothing was signed.`,
          );
        }
        member = {tenantId: who.tenantId, master};
        if (typeof master.parentId === 'string') member.parent = await this.tenancyMaster(master.parentId);
      }
    }

    // The invoice's tenancy: the creator's shard, and whether the ledger can price the payment now.
    let invoiceTenant: string | undefined;
    let invoiceFamily: string | undefined;
    if (fields.kind === 'tenancy') {
      const shard = await this.invoiceShard(fields.tenantId!, creator);
      const why = invoiceUnpriceable(shard.state, fields.tenantId!, at);
      if (why) {
        throw fail(
          'NODE_UNREACHABLE',
          `The invoice's tenancy cannot price this payment now (${why}): the ledger would refuse it, and a ledger payment cannot wait. Retry after the tenancy's next sync, or pay the invoice's address on L1. Nothing was signed.`,
        );
      }
      invoiceTenant = shard.id;
      // A tenancy's family root enters it: a sub-tenancy's copy names its parent.
      const parentId = isObj(shard.state?.copy) ? shard.state.copy.parentId : undefined;
      invoiceFamily = typeof parentId === 'string' && HEX64.test(parentId) ? parentId : fields.tenantId!;
    }

    // Q4: a payment that names a tenancy is never raised for approval.
    if ((member || fields.kind === 'tenancy') && check.key !== 'skip') {
      let key: {stake: number; hash: string; policy: unknown} | null;
      try {
        key = await host.signingKey(check.key === 'own' ? undefined : check.key);
      } catch (e) {
        throw fail('NODE_UNREACHABLE', `This key's authority on the identity could not be read, so whether the payment needs approval is unknown. Nothing was signed. Try again.`, e);
      }
      const o = {tagged: !!member, tenancyInvoice: fields.kind === 'tenancy'};
      let approval = payInvoiceApprovalProblem(payerDoc, key, {network, token, amount}, o);
      // M-B: a member's tagged payment the switch-off rule refuses is checked again once the switch reads on (fresh just
      // before signing; any failure reads off and keeps the refusal). The owner key's direct payment never reads it.
      if (approval && member && key) {
        let on = false;
        try {
          on = (await host.tagFreeFeesOn(check.key === 'own')) === true;
        } catch {
          on = false;
        }
        if (on) approval = payInvoiceApprovalProblem(payerDoc, key, {network, token, amount}, {...o, tagFreeOn: true});
      }
      if (approval) throw fail(approval.code as any, approval.message);
    }

    const base = {namespace: host.config.namespace, contract: transfer, payer: host.identity, invoice: invoiceId, wallet, creator, network, token, amount, ...(invoiceTenant ? {invoiceTenant} : {})};
    let tx: Rec;
    let payerFee = '0';
    let payerShard: string | undefined;
    let entryLabel: string | undefined = invoiceFamily;
    if (member) {
      const built = buildMemberPayInvoice({...base, tenantId: member.tenantId, master: member.master, ...(member.parent ? {parent: member.parent} : {}), payerState: payerDoc, expireAt, now});
      tx = built.tx;
      payerFee = built.quote.fee;
      payerShard = built.shardId;
      // Routed by the payer's tenancy family: the tag writes its shard (the invoice's shard may be another family's).
      entryLabel = built.entryLabel;
      const feesProblem = payInvoiceFundsProblem(invoiceId, fields, walletDoc, payerDoc, payerFee);
      if (feesProblem) throw fail(feesProblem.code as any, feesProblem.message);
    } else {
      tx = buildPayInvoice({...base, expireAt});
    }
    const serviceFee = fields.kind === 'tenancy' && fields.fees ? invoiceQuote(fields.fees, amount).serviceFee : '0';
    const shardIds = {...(invoiceTenant ? {invoice: invoiceTenant} : {}), ...(payerShard ? {payer: payerShard} : {})};
    return {fields, tx, entryLabel, serviceFee, payerFee, payerTenantId: member ? member.tenantId : null, shardIds};
  }

  /**
   * The `$o.invoiceTenant` a confirm of a `payinvoice` proposal must name (Varnir.CryptoTransfer re-runs every invoice
   * check at the confirm, ledgerInvoiceFeeContext included): the invoice creator's shard of its tenancy, worked out now
   * from the agreed read, as payInvoice works it out; null for a hub invoice, and for a malformed tenancy one (the ledger
   * pays it with no tenancy and asks for no shard). The proposal does not record it: a reshard since the raise moves it.
   * Nothing is signed; a read that fails is the retryable NODE_UNREACHABLE.
   */
  async confirmInvoiceTenant(invoiceId: string): Promise<string | null> {
    if (typeof invoiceId !== 'string' || !HEX64.test(invoiceId)) throw fail('VALIDATION', 'confirmTransfer: the proposal records no valid invoice id.');
    this.requireInvoiceQuorum('confirmTransfer');
    const read = (await this.invoiceRead([invoiceId])).get(invoiceId)!;
    const doc = read.doc;
    if (!doc) {
      if (notFoundRead(read.why)) throw fail('NOT_FOUND', `invoice ${invoiceId} is not on the ledger (${read.why}). Nothing was signed.`);
      throw fail('NODE_UNREACHABLE', `invoice ${invoiceId} could not be read from the ledger nodes (${read.why || 'no answer'}). Nothing was signed. Try again.`);
    }
    if (invoiceTenancyOf(doc) !== 'tenancy') return null;
    if (typeof doc.creator !== 'string' || !HEX64.test(doc.creator)) throw fail('VALIDATION', 'the invoice names no creator. Nothing was signed.');
    return (await this.invoiceShard(doc.tenantId as string, doc.creator)).id;
  }

  /** A tenancy master read with the agreed invoice read; nothing is signed when it fails. */
  private async tenancyMaster(tenantId: string): Promise<Rec> {
    const read = (await this.invoiceRead([tenantId])).get(tenantId)!;
    const master = read.doc;
    if (!master) {
      if (notFoundRead(read.why)) throw fail('TENANT_READ_FAILED', `The tenancy ${tenantId} is not on the ledger nodes (${read.why}). Nothing was signed.`);
      throw fail('NODE_UNREACHABLE', `The tenancy ${tenantId} could not be read from the ledger nodes (${read.why || 'no answer'}). Nothing was signed. Try again.`);
    }
    if (master.kind !== 'varnir.tenant' || master.tenantId !== tenantId) throw fail('TENANT_READ_FAILED', `${tenantId} is not a tenancy stream. Nothing was signed.`);
    return master;
  }

  /**
   * The invoice creator's shard of `tenantId` (invoiceCreatorShard over agreed reads). A stream no agreeing nodes could
   * read, or shard copies that do not settle on one shard (a reshard in flight), is the retryable NODE_UNREACHABLE.
   */
  private async invoiceShard(tenantId: string, creator: string): Promise<{id: string; state: any}> {
    let unreadable: string | null = null;
    const readStream = async (id: string) => {
      const r = (await this.invoiceRead([id])).get(id)!;
      if (!r.doc && !notFoundRead(r.why)) unreadable = r.why || 'no answer';
      return r.doc;
    };
    try {
      return await invoiceCreatorShard(tenantId, creator, readStream);
    } catch (e) {
      const why = unreadable ? `a stream could not be read from the ledger nodes: ${unreadable}` : e instanceof Error ? e.message : String(e);
      throw fail(
        'NODE_UNREACHABLE',
        `The invoice's tenancy shard for its creator could not be worked out (${why}), so the payment cannot name it. Nothing was signed. Retry later, or pay the invoice's address on L1.`,
        e,
      );
    }
  }

  // ── helpers ────────────────────────────────────────────────────────────

  private invoicesContract(): string {
    const contract = this.host.config.contracts.invoices;
    if (!contract) {
      throw fail(
        'VALIDATION',
        "Invoices are not on the ledger on this network (config.contracts has no 'invoices'). Pass endpoints.contracts.invoices (the Varnir.Invoices id) when the scanner has it switched on, or use createScannerInvoice() where it has not.",
      );
    }
    return contract;
  }

  /**
   * Agreeing nodes an invoice read needs: the client's own nodeReadQuorum when the configured invoices contract is the
   * testnet's or allowSingleNodeInvoiceReads is set, else at least 2. An explicit signal, never a guess from names or hosts.
   */
  invoiceQuorum(): number {
    const q = this.host.nodeReadQuorum;
    if (this.host.config.contracts.invoices === TESTNET_INVOICES_CONTRACT || this.host.allowSingleNodeInvoiceReads) return q;
    return Math.max(q, 2);
  }

  /** Refuses up front when too few ledger nodes are configured for the agreement the reads need. */
  private requireInvoiceQuorum(action: string): void {
    const have = this.host.config.ledgerNodes.length;
    if (have === 0) throw fail('VALIDATION', `${action}: no ledger nodes are configured (endpoints.ledgerNodes).`);
    const need = this.invoiceQuorum();
    if (have < need) {
      throw fail(
        'VALIDATION',
        `${action}: give at least ${need} ledger nodes (invoice reads need ${need} agreeing nodes unless the invoices contract is the testnet's; allowSingleNodeInvoiceReads: true is only for a private dev/test ledger). Got ${have}.`,
      );
    }
  }

  /**
   * The read behind the pay-to address, the amount recompute, the token registry, the tenancy and the retry lookups:
   * invoiceQuorum agreeing ledger nodes, and NEVER the gateway fallback (a gateway must not be able to name the address
   * a customer pays or the decimals an amount is signed at).
   */
  private invoiceRead(ids: string[]): Promise<Map<string, InvoiceRead>> {
    return this.host.read(ids, this.invoiceQuorum());
  }

  /**
   * `[token key, decimals]` for `currency`: native, an address or a symbol, from the token registry stream read with the
   * agreed invoice read (never a gateway). Unreadable: retryable NODE_UNREACHABLE, nothing signed; agreed absent:
   * VALIDATION; a disabled token, an ambiguous symbol or invalid decimals: VALIDATION.
   */
  async invoiceAsset(cfg: VarnirChainConfig & {alias: VarnirChainInput}, currency: string): Promise<[string, number, string]> {
    const text = String(currency ?? 'native').trim();
    if (['native', '#native'].includes(text.toLowerCase())) return ['#native', cfg.nativeDecimals, cfg.nativeSymbol];
    const isAddress = TOKEN_ADDRESS.test(text);
    // registryTokenKey decodes a Tron base58 address (and refuses a bad one, or one on another family) before any read.
    const wanted = isAddress ? this.host.registryTokenKey(cfg.ledgerCode, text) : null;
    const tokens = await this.invoiceRegistry();
    const matches = tokens.filter(
      (t) => t.network.toLowerCase() === cfg.ledgerCode.toLowerCase() && (wanted !== null ? t.address.toLowerCase() === wanted.toLowerCase() : t.symbol.toLowerCase() === text.toLowerCase()),
    );
    const live = matches.filter((t) => t.enabled);
    if (live.length === 0) {
      throw fail(
        'VALIDATION',
        `${currency} is ${matches.length ? 'disabled in' : 'not in'} the token registry for ${cfg.alias}` +
          (matches.length ? ', so it cannot be invoiced.' : ', so its decimals are unknown and an amount cannot be scaled safely.') +
          ' See listTokens().',
      );
    }
    if (live.length !== 1) throw fail('VALIDATION', `'${currency}' is ambiguous on ${cfg.alias} (${live.length} registry entries): give its address (listTokens() shows them).`);
    const token = live[0]!;
    const decimals = token.decimals;
    if (typeof decimals !== 'number' || !Number.isInteger(decimals) || decimals < 0 || decimals > 36) {
      throw fail('VALIDATION', `${currency} has no valid decimals (0 to 36) in the token registry for ${cfg.alias}, so an amount cannot be scaled safely.`);
    }
    return [token.address, decimals, token.symbol];
  }

  private async invoiceRegistry() {
    const stream = this.host.config.tokenRegistryStream;
    if (!stream) throw fail('VALIDATION', 'This network has no token registry stream (endpoints.tokenRegistryStream), so no token can be invoiced. Nothing was signed.');
    const read = (await this.invoiceRead([stream])).get(stream)!;
    if (!read.doc && notFoundRead(read.why)) {
      throw fail('VALIDATION', `The token registry stream is absent on the agreeing ledger nodes (${read.why}): no token can be invoiced on this network. Nothing was signed.`);
    }
    if (!read.doc || Object.keys(read.doc).length === 0) {
      throw fail(
        'NODE_UNREACHABLE',
        `The token registry could not be read from the ledger nodes (${read.why || 'no answer'}), so the token's address and decimals cannot be confirmed. Nothing was signed. Try again.`,
      );
    }
    return registryEntries(read.doc);
  }

  /**
   * A wallet named by id, read from the ledger: it must be this identity's. Only an agreed absence is NOT_FOUND; a
   * failed read is OUTCOME_UNKNOWN with the retry token and a retryable NODE_UNREACHABLE without.
   */
  private async walletFromLedger(walletId: string, hasToken: boolean): Promise<WalletView> {
    if (typeof walletId !== 'string' || !HEX64.test(walletId)) throw fail('VALIDATION', "walletId is the wallet's 64-hex stream id.");
    const read = (await this.invoiceRead([walletId])).get(walletId)!;
    const doc = read.doc;
    if (!doc) {
      if (notFoundRead(read.why)) throw fail('NOT_FOUND', `wallet ${walletId} is not on the ledger (${read.why}).`);
      throw fail(
        hasToken ? 'OUTCOME_UNKNOWN' : 'NODE_UNREACHABLE',
        `wallet ${walletId} could not be read from the ledger nodes (${read.why || 'no answer'}): this says nothing about whether an earlier create committed. Nothing was signed. Try again.`,
      );
    }
    if (doc.owner !== this.host.identity) throw fail('NOT_OWNER', 'an invoice is paid to a wallet its creator owns.');
    if (typeof doc.network !== 'string' || typeof doc.address !== 'string' || !doc.address) throw fail('VALIDATION', `${walletId} is not a wallet.`);
    const alias = aliasOf(doc.network);
    const wallet: Wallet = {
      id: walletId,
      address: doc.address,
      chain: (alias ?? doc.network) as VarnirChainInput,
      symbol: alias ? chainConfig(alias).nativeSymbol : '',
      keyMethod: doc.keyMethod === 'mpc-tss' ? 'mpc-tss' : 'standard',
    };
    return {id: walletId, address: doc.address, network: doc.network, state: doc, wallet, problem: null, unreadable: false};
  }

  /**
   * A listed or claimed wallet bound to its LEDGER state: the pay-to address and the wallet fields come from the agreed
   * ledger document, never from the gateway's listing or claim answer. `problem` is set (never signed for) when the
   * state is unreadable, not owned by this identity, has no address, is on another network, or its address differs.
   */
  private async walletView(wallet: Wallet, cfg: VarnirChainConfig & {alias: VarnirChainInput}, claimed = false, ctx: {signedAny: boolean} | null = null): Promise<WalletView> {
    let read = (await this.invoiceRead([wallet.id])).get(wallet.id)!;
    let doc = read.doc;
    if (claimed) {
      // Read until the ledger shows the assignment (no owner yet is lag, not a lie).
      for (const ms of LedgerInvoices.claimedWalletReadDelaysMs) {
        if (doc && doc.owner !== undefined && doc.owner !== null && doc.owner !== '') break;
        await sleep(ms);
        read = (await this.invoiceRead([wallet.id])).get(wallet.id)!;
        doc = read.doc;
      }
      if (!doc || doc.owner === undefined || doc.owner === null || doc.owner === '') {
        throw fail(
          'OUTCOME_UNKNOWN',
          `The wallet this call claimed (${wallet.id}) is not yet visible as yours on the ledger nodes. ${signedNote(ctx)} Retry with walletId set to it: never claim again.`,
        );
      }
      if (doc.address !== wallet.address) {
        // The claim answer named another address than the ledger holds for this wallet: never signed for.
        return {
          id: wallet.id,
          address: null,
          network: wallet.chain,
          state: doc,
          wallet,
          problem: `the claim answer named the address ${String(wallet.address)}, but the ledger holds ${String(doc.address)} for this wallet`,
          unreadable: false,
        };
      }
    }
    const view: WalletView = {
      id: wallet.id,
      address: null,
      network: wallet.chain,
      state: doc,
      wallet,
      problem: null,
      // A read that failed is an outage, not "unusable"; an agreed absence is a wallet that does not exist.
      unreadable: !doc && !notFoundRead(read.why),
    };
    if (!doc) view.problem = notFoundRead(read.why) ? 'the ledger nodes agree it does not exist' : 'its ledger state could not be read, so its pay-to address is unverified';
    else if (doc.owner !== this.host.identity) view.problem = 'the ledger does not show this identity as its owner';
    else if (typeof doc.address !== 'string' || !doc.address) view.problem = 'the ledger state has no address';
    else if (typeof doc.network !== 'string' || aliasOf(doc.network) !== cfg.alias) view.problem = `the ledger shows it on '${String(doc.network)}', not ${cfg.alias}`;
    else if (doc.address !== wallet.address) view.problem = "the ledger's address differs from the gateway's listing";
    else {
      view.address = doc.address;
      view.wallet = {id: wallet.id, address: doc.address, chain: cfg.alias, symbol: cfg.nativeSymbol, keyMethod: doc.keyMethod === 'mpc-tss' ? 'mpc-tss' : wallet.keyMethod};
    }
    return view;
  }

  /**
   * The tenancy this identity's invoice belongs to, when it is a member (a `tm` record, as Varnir.Invoices
   * memberRecordOf reads it: no lease, `expires` unread), with the terms a member-signed invoice carries; null for a hub invoice. Only a tenancy in
   * membership signing whose CURRENT invoice fee rule has `memberSigned: true` takes one: any other is
   * VALIDATION (the tenancy does not allow member-signed invoices). Read with the agreed invoice read; nothing is signed when it fails.
   */
  private async memberTenancy(cfg: VarnirChainConfig, tokenKey: string, expireAt: number): Promise<Tenancy | null> {
    const identity = this.host.identity;
    const own = (await this.invoiceRead([identity])).get(identity)!;
    if (!own.doc) {
      if (notFoundRead(own.why)) return null; // the ledger refuses a create by an identity it does not hold anyway
      throw fail('NODE_UNREACHABLE', `This identity's own stream could not be read from the ledger nodes (${own.why || 'no answer'}), so whether it belongs to a tenancy is unknown. Nothing was signed. Try again.`);
    }
    const tm = own.doc.tm;
    const now = Date.now();
    if (!isObj(tm)) return null;
    const tenantId = membershipMasterOf(tm);
    if (!tenantId) throw fail('VALIDATION', "This identity belongs to a tenancy (an older membership record that does not name it), so the tenancy whose fees its invoice carries can't be found: no invoice can be created for it. Nothing was signed.");
    const read = (await this.invoiceRead([tenantId])).get(tenantId)!;
    const master = read.doc;
    if (!master) {
      if (notFoundRead(read.why)) throw fail('TENANT_READ_FAILED', `The tenancy ${tenantId} this identity belongs to is not on the ledger nodes (${read.why}). Nothing was signed.`);
      throw fail('NODE_UNREACHABLE', `The tenancy ${tenantId} could not be read from the ledger nodes (${read.why || 'no answer'}). Nothing was signed. Try again.`);
    }
    if (master.kind !== 'varnir.tenant' || master.tenantId !== tenantId) throw fail('TENANT_READ_FAILED', `${tenantId} is not a tenancy stream. Nothing was signed.`);
    if (typeof master.parentId === 'string') throw fail('VALIDATION', 'This identity belongs to a sub-tenancy, which has no invoice fees yet (v1): no invoice can be created for it. Nothing was signed.');
    if (master.suspended) throw fail('CONTRACT_REJECTED', 'This identity belongs to a suspended tenancy: its invoices are refused. Nothing was signed.');
    let mode: 'live' | 'membership';
    try {
      mode = signingMode(master);
    } catch (e) {
      throw fail('VALIDATION', e instanceof Error ? e.message : String(e));
    }
    const fc = master.feeConfig;
    if (mode !== 'membership') {
      throw fail(
        'VALIDATION',
        `This identity belongs to tenancy ${tenantId}, which signs every transaction itself (signing mode '${mode}', not membership), so this tenancy does not allow member-signed invoices. Nothing was signed.`,
      );
    }
    if (!isObj(fc) || !isObj(fc.invoiceFee) || fc.invoiceFee.memberSigned !== true) {
      throw fail('VALIDATION', `This identity belongs to tenancy ${tenantId}, and this tenancy does not allow member-signed invoices: ask the tenancy to allow them. Nothing was signed.`);
    }
    const member = membershipProblem(master, identity, own.doc);
    if (member) throw member;
    let fees: InvoiceFees;
    let shardId: string;
    try {
      fees = invoiceTermsFor(master, fc.version, cfg.ledgerCode, tokenKey);
      shardId = shardStreamId(tenantId, shardIndexFor(identity, fc));
    } catch (e) {
      throw fail('VALIDATION', `${e instanceof Error ? e.message : String(e)}. Nothing was signed.`);
    }
    return {id: tenantId, version: fc.version, shardId, fees};
  }
}

/**
 * Why an invoice of `amountRaw` cannot be paid on this chain, or null: invoices are paid by ONE deposit of the exact
 * amount, and l1-relay and minigate drop a deposit below its asset's deposit minimum (@varnir/network-codes
 * deposit-minimum.ts, owner ruling 2026-11-10), so the ledger would hold an invoice nobody can pay. The ledger's
 * `create` does not check it. These are the published defaults: a gateway override (DEPOSIT_MINIMUMS) is server config
 * this client cannot see. Bitcoin, Solana and a token with no known value have no minimum.
 */
export function ledgerInvoiceMinimumProblem(cfg: Pick<VarnirChainConfig, 'ledgerCode' | 'label'>, tokenKey: string, symbol: string, decimals: number, amountRaw: string): string | null {
  const native = tokenKey === '#native';
  const m = depositMinimum({network: cfg.ledgerCode, contract: native ? null : tokenKey, symbol, decimals});
  if (!m.gated || BigInt(amountRaw) >= m.raw) return null;
  return `The minimum payment on ${cfg.label} is ${m.whole} ${symbol}. Smaller deposits are not registered, so this invoice could never be paid. Nothing was signed.`;
}

/** A chain input (alias or ledger code) as its alias, or VALIDATION. */
function chainAliasOrThrow(chain: string): VarnirChainInput {
  const alias = aliasOf(chain);
  if (!alias) throw fail('VALIDATION', `Unknown chain '${chain}'. Known chains: ${Object.keys(VARNIR_CHAINS).join(', ')}.`);
  return alias;
}

/** The invoice's expiry: `expiresAt`, or `base` + `expiresIn` s, or `base` + the default; after now (unless lookup only), at most 90 days. */
function invoiceExpiry(now: number, base: number, expiresAt: number | undefined, expiresIn: number | undefined, allowPast: boolean): number {
  if (expiresAt !== undefined && expiresIn !== undefined) throw fail('VALIDATION', 'Give either expiresAt or expiresIn, not both.');
  if (expiresIn !== undefined && !Number.isSafeInteger(expiresIn)) throw fail('VALIDATION', 'expiresIn is a whole number of seconds.');
  const expires = expiresAt !== undefined ? expiresAt : expiresIn !== undefined ? base + expiresIn * 1000 : base + INVOICE_DEFAULT_TTL_MS;
  if (!Number.isSafeInteger(expires)) throw fail('VALIDATION', "The invoice's expiry must be a time (ms) after now.");
  // allowPast: a lookup-only token is in the past, and so may be the expiry derived from it (nothing is signed);
  // only an expiry at or before the epoch is refused then.
  if ((expires <= now && !allowPast) || expires <= 0) throw fail('VALIDATION', "The invoice's expiry must be a time (ms) after now.");
  if (expires > now + NINETY_DAYS_MS) throw fail('VALIDATION', 'An invoice may stay open at most 90 days on any ledger (30 by default).');
  return expires;
}
