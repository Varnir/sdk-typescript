/**
 * Invoices on the ledger (the invoice-fees decision; the tenant deposit-fee design
 * §16). Pure helpers shared by the tenancy gateway, the hub flow and the pay page: Varnir.Invoices' wallet index key,
 * the next free amount on a reused wallet, the fee terms a tenancy invoice snapshots, the quote a payer sees before
 * paying (the gross to send, both fees, what the merchant receives), and the unsigned `create` / `cancel`
 * transactions. The ledger (Varnir.Invoices, Varnir.Deposit) is the authority; these mirror it so a client can show
 * the same figures before anything is signed. Payment links and payment requests are invoices.
 */
import {sha256} from '@noble/hashes/sha256';
import {bytesToHex, utf8ToBytes} from '@noble/hashes/utils';
import {stampExpiry} from './expiry.js';
import {buildMembershipTransfer, type MembershipTransfer} from './tenant-tag.js';

const isObj = (v: unknown): v is Record<string, any> => typeof v === 'object' && v !== null && !Array.isArray(v);
const DIGITS = /^[0-9]{1,30}$/;
const lower = (a: bigint, b: bigint): bigint => (a < b ? a : b);

/** One fee's terms for one asset, as an invoice snapshots them. */
export interface InvoiceFeeTerms {
  bps: number;
  min: string;
  flat: string;
}

/** A tenancy invoice's two fees: the service fee (never 0) and the optional invoice deposit fee. */
export interface InvoiceFees {
  service: InvoiceFeeTerms;
  deposit: InvoiceFeeTerms | null;
}

/** What the payer sees before paying: the gross to send, the two fees taken from it, and what the merchant receives. */
export interface InvoiceQuote {
  gross: string;
  serviceFee: string;
  depositFee: string;
  merchantReceives: string;
}

/** The testnet's Varnir.Invoices contract id: the one explicit signal that a single-node invoice read is the client's own choice. */
export const TESTNET_INVOICES_CONTRACT = '6957783681f591c5c85421bc778c483d9ffbdfb6cd4e8150adf3f61a0606a32e';

/** An invoice's default life: 30 days (the ledger's default limit, on its own clock) minus an hour of margin. */
export const INVOICE_DEFAULT_TTL_MS = 30 * 86_400_000 - 3_600_000;

/**
 * The next free amount a ledger refusal `INVOICE_AMOUNT_TAKEN <n>` names, or null for any other refusal (the gateway's
 * amountTakenOf). Display only: createInvoice never follows this number, it recomputes the free amount itself.
 */
export function parseInvoiceAmountTaken(message: string): string | null {
  return /INVOICE_AMOUNT_TAKEN ([1-9][0-9]{0,29})\b/.exec(String(message ?? ''))?.[1] ?? null;
}

/** Varnir.Invoices' default ceilings when Varnir has set none: 1.2% service, 1% deposit, no asset caps. */
export const INVOICE_DEFAULT_CEILING = {service: {bps: 120, assets: {}}, deposit: {bps: 100, assets: {}}};

/** The contracts' canonicalNetwork: lower-case, the Tron Nile and Shasta spellings folded. */
function canonicalNetwork(network: string): string {
  const n = String(network).toLowerCase();
  return n === 'trx-nile' ? 'niles' : n === 'trx-shasta' ? 'shasta' : n;
}

/** A token as invoices and fee rules key it: a hex address in lower case (the 0x kept), anything else as given. */
export function invoiceToken(token: string | undefined): string {
  const t = token ? String(token) : '#native';
  return /^(0x)?[0-9A-Fa-f]+$/.test(t) ? t.toLowerCase() : t;
}

/** Varnir.Invoices indexKey: `"<canonical network>:<token>:<amount>"`, a hex token in lower case without its 0x. */
export function invoiceIndexKey(network: string, token: string | undefined, amount: string): string {
  const t = invoiceToken(token);
  return `${canonicalNetwork(network)}:${/^(0x)?[0-9a-f]+$/.test(t) ? t.replace(/^0x/, '') : t}:${amount}`;
}

/** The ledger id of the invoice a `create` transaction makes: sha256(umid + "invoice"). */
export function invoiceIdOf(umid: string): string {
  return bytesToHex(sha256(utf8ToBytes(String(umid) + 'invoice')));
}

/**
 * Wallet reuse (decision #3, #4): null when `amount` is free on the wallet for this asset, otherwise the next free
 * amount (the amount plus one smallest unit, then plus two, ...), the one the ledger's clash refusal names. Expired
 * entries do not count, unless they are reserved (below).
 *
 * A reserved entry (`reserved: <l2.hold id>`, a held ledger payment of the invoice: Varnir.CryptoTransfer
 * `payinvoice`, plan 2026-11-27-invoices-paid-by-ledger-transfer.md §6) counts as taken even past its expiry, as
 * Varnir.Invoices `openIndexOf` keeps it, so this never predicts a free amount the ledger refuses as
 * INVOICE_AMOUNT_TAKEN.
 */
export function nextFreeInvoiceAmount(wallet: unknown, network: string, token: string | undefined, amount: string, now: number): string | null {
  const idx = isObj(wallet) && isObj(wallet.openInvoices) ? wallet.openInvoices : {};
  const taken = (a: string) => isOpenEntry(idx[invoiceIndexKey(network, token, a)], now);
  if (!taken(amount)) return null;
  let next = BigInt(amount) + 1n;
  while (taken(next.toString())) next += 1n;
  return next.toString();
}

/** Varnir.Invoices openIndexOf's keep rule for one index entry: unexpired, or reserved by a held ledger payment. */
function isOpenEntry(e: unknown, now: number): e is {invoiceId: string; expires: number; reserved?: unknown} {
  return isObj(e) && typeof e.invoiceId === 'string' && Number.isSafeInteger(e.expires) && (e.expires > now || e.reserved !== undefined);
}

/**
 * The wallet's open invoices as `{key, invoiceId, expires}`, plus `reserved` (the l2.hold id) on an entry a held
 * ledger payment reserves. Unexpired entries, and reserved entries also past their expiry (see nextFreeInvoiceAmount).
 */
export function openInvoicesOf(wallet: unknown, now: number): {key: string; invoiceId: string; expires: number; reserved?: string}[] {
  const idx = isObj(wallet) && isObj(wallet.openInvoices) ? wallet.openInvoices : {};
  return Object.keys(idx)
    .sort()
    .filter((k) => isOpenEntry(idx[k], now))
    .map((k) => {
      const e = idx[k];
      return typeof e.reserved === 'string' ? {key: k, invoiceId: e.invoiceId, expires: e.expires, reserved: e.reserved} : {key: k, invoiceId: e.invoiceId, expires: e.expires};
    });
}

function clamp(part: unknown, cap: unknown, assetKey: string): InvoiceFeeTerms | null {
  if (!isObj(part) || !Number.isInteger(part.bps) || part.bps < 0 || part.bps > 300 || !isObj(part.assets)) throw new Error("the tenancy's invoice fee is malformed");
  const row = part.assets[assetKey];
  if (row === undefined || row === null) return null;
  if (!isObj(row) || !DIGITS.test(row.min) || !DIGITS.test(row.flat)) throw new Error("the tenancy's invoice fee is malformed");
  const c = isObj(cap) && isObj(cap.assets) ? cap.assets[assetKey] : undefined;
  const capOf = (f: 'min' | 'flat') => (isObj(c) && DIGITS.test(c[f]) ? BigInt(c[f]) : 0n);
  const capBps = isObj(cap) && Number.isInteger(cap.bps) ? cap.bps : 0;
  return {bps: Math.min(part.bps, capBps), min: lower(BigInt(row.min), capOf('min')).toString(), flat: lower(BigInt(row.flat), capOf('flat')).toString()};
}

/**
 * The fees a tenancy invoice snapshots now (Varnir.Invoices tenancyTerms): the tenancy's `invoiceFee` at fee config
 * `version` (the master's current or previous config, or a shard copy shaped as one) for `network:token` (the
 * wallet's ledger network code), clamped to Varnir's `invoiceFeeCeiling`. Throws, with the ledger's reason, when the
 * tenancy has no invoice fee, does not invoice this asset, or would charge a service fee of 0.
 */
export function invoiceTermsFor(master: unknown, version: number, network: string, token: string | undefined): InvoiceFees {
  if (!isObj(master)) throw new Error('the tenancy could not be read');
  const fc = isObj(master.feeConfig) && master.feeConfig.version === version ? master.feeConfig : isObj(master.previousFeeConfig) && master.previousFeeConfig.version === version ? master.previousFeeConfig : null;
  const rule = fc ? fc.invoiceFee : undefined;
  if (!isObj(rule) || !isObj(rule.service)) throw new Error('this tenancy has set no invoice fee: its members cannot create invoices until it does');
  const ceiling: any = master.invoiceFeeCeiling ?? INVOICE_DEFAULT_CEILING;
  const assetKey = `${network}:${invoiceToken(token)}`;
  const service = clamp(rule.service, ceiling.service, assetKey);
  if (!service) throw new Error(`this tenancy does not invoice ${assetKey}`);
  if (service.min === '0') throw new Error(`Varnir's ceiling for this tenancy allows no service fee minimum on ${assetKey}: no invoice in it until Varnir lists it`);
  let deposit = rule.deposit === undefined || rule.deposit === null ? null : clamp(rule.deposit, ceiling.deposit, assetKey);
  if (deposit && deposit.bps === 0 && deposit.min === '0' && deposit.flat === '0') deposit = null;
  return {service, deposit};
}

function feeOf(t: InvoiceFeeTerms | null | undefined, a: bigint): bigint {
  if (!t || !Number.isInteger(t.bps) || !DIGITS.test(t.min) || !DIGITS.test(t.flat)) return 0n;
  let base = (a * BigInt(t.bps)) / 10000n;
  if (base < BigInt(t.min)) base = BigInt(t.min);
  return base + BigInt(t.flat);
}

/**
 * What a payment of `gross` (raw units) pays (Varnir.Deposit tiFeesOf on the snapshot): each fee is bps of the gross
 * rounded down, at least its minimum, plus its flat part; together at most half the gross, the service fee first. A
 * hub invoice (`fees` null) takes nothing. The ledger also clamps to the tenancy's current rule and Varnir's current
 * ceiling at the payment, so the payment can only cost less than this.
 */
export function invoiceQuote(fees: InvoiceFees | null, gross: string): InvoiceQuote {
  if (!DIGITS.test(gross) && !/^[0-9]{31,40}$/.test(gross)) throw new Error('gross must be a whole-number string');
  const a = BigInt(gross);
  const half = a / 2n;
  const service = fees ? lower(feeOf(fees.service, a), half) : 0n;
  const deposit = fees ? lower(feeOf(fees.deposit, a), half - service) : 0n;
  return {gross, serviceFee: service.toString(), depositFee: deposit.toString(), merchantReceives: (a - service - deposit).toString()};
}

/** The unsigned Varnir.Invoices `create`: a hub invoice, or a tenancy one with the tag the creator signs. */
export function buildInvoiceCreate(o: {
  namespace?: string;
  contract: string;
  creator: string;
  wallet: string;
  network: string;
  token: string;
  amount: string;
  expires: number;
  /**
   * A tenancy invoice: the creator's tenancy, its fee config version, the creator's shard and the terms that apply.
   * The shard is a signed input (`$i.tenant`, the tenancy's key signs it: its gateway) unless `memberSigned` is set:
   * then it is named as an unsigned output (`$o.tenant`), which the ledger takes only from a tenancy whose current
   * invoice fee rule has `memberSigned: true`, the creator's own membership record being the proof (as a transfer).
   * `tagFree` (implies `memberSigned`; Varnir.Invoices from the ledger-only invoices design step 1): no
   * tenant tag at all. The ledger finds the tenancy from the creator's membership record, and the creator signs the
   * terms in `invoice.fees`; `id` and `version` are not sent. An older Varnir.Invoices refuses this shape cleanly
   * ("invoice.fees is not a field"); the tagged member-signed shape is taken by both.
   */
  tenant?: {id: string; version: number; shardId: string; fees: InvoiceFees; memberSigned?: boolean; tagFree?: boolean};
  /** `$expire` (ms since the epoch) instead of now + 3 minutes: an SDK's retry token. */
  expireAt?: number;
}): any {
  const owner: any = {$stream: o.creator, invoice: {network: o.network, token: o.token, amount: o.amount, expires: o.expires}};
  const $i: any = {owner};
  const $o: any = {wallet: {$stream: o.wallet}};
  if (o.tenant?.tagFree) {
    owner.invoice.fees = o.tenant.fees;
    $o.tenant = {$stream: o.tenant.shardId};
  } else if (o.tenant) {
    owner.tenant = {id: o.tenant.id, version: o.tenant.version, maxFee: '0', invoiceFee: o.tenant.fees};
    if (o.tenant.memberSigned) $o.tenant = {$stream: o.tenant.shardId};
    else $i.tenant = {$stream: o.tenant.shardId};
  }
  // Re-review HIGH: `$expire` in the signed payload, so a signed create cannot be replayed later under a new umid
  // (hybrids also refuse a transaction without one). A gateway that prepares it may set its own window. A member-signed
  // create (the shard in `$o.tenant`) needs it: Varnir.Invoices refuses one without `$expire` within the next hour.
  return stampExpiry({$namespace: o.namespace ?? 'varnir', $contract: o.contract.includes('@') ? o.contract : `${o.contract}@1`, $entry: 'create', $i, $o} as any, o.expireAt);
}

/** The unsigned Varnir.Invoices `cancel`: the creator closes its open invoice and frees the amount. */
export function buildInvoiceCancel(o: {namespace?: string; contract: string; creator: string; invoice: string; wallet: string; expireAt?: number}): any {
  return stampExpiry({$namespace: o.namespace ?? 'varnir', $contract: o.contract.includes('@') ? o.contract : `${o.contract}@1`, $entry: 'cancel', $i: {owner: {$stream: o.creator}}, $o: {invoice: {$stream: o.invoice}, wallet: {$stream: o.wallet}}} as any, o.expireAt);
}

/**
 * Varnir.CryptoTransfer `payinvoice` (the invoices-paid-by-ledger-transfer design section 2), signed by
 * the payer: the invoice's exact amount, network and token, `ref` = the invoice id, and the invoice, its wallet and its
 * creator as outputs. An untagged payer (not a tenancy member). A tenancy invoice also names the creator's shard of its
 * tenancy as `$o.invoiceTenant` (last, so a hub invoice's bytes are unchanged). A member payer signs
 * buildMemberPayInvoice instead.
 */
export function buildPayInvoice(o: {
  namespace?: string;
  contract: string;
  payer: string;
  invoice: string;
  wallet: string;
  creator: string;
  network: string;
  token: string;
  amount: string;
  /** A tenancy invoice: the creator's shard of its tenancy (invoiceCreatorShard). Never on a hub invoice. */
  invoiceTenant?: string;
  expireAt?: number;
}): any {
  const $o: any = {invoice: {$stream: o.invoice}, wallet: {$stream: o.wallet}, to: {$stream: o.creator}};
  if (o.invoiceTenant) $o.invoiceTenant = {$stream: o.invoiceTenant};
  return stampExpiry(
    {
      $namespace: o.namespace ?? 'varnir',
      $contract: o.contract.includes('@') ? o.contract : `${o.contract}@1`,
      $entry: 'payinvoice',
      $i: {owner: {$stream: o.payer, network: o.network, token: o.token, amount: o.amount, invoiceId: o.invoice, ref: o.invoice}},
      $o,
    } as any,
    o.expireAt,
  );
}

/**
 * The `payinvoice` a tenancy MEMBER signs: its tagged transfer (buildMembershipTransfer: the tag with maxFee, its own
 * shard as `$o.tenant`, `$r.tenant`/`$r.parent` as needed) to the invoice's creator with `invoiceId` and `ref` on
 * `$i.owner`, `$entry: payinvoice`, and the invoice, its wallet and (a tenancy invoice) the creator's shard as
 * `$o.invoiceTenant`, exactly as Varnir's live testnet payinvoice drill builds it. The payer is
 * debited the amount plus `quote.fee` (its own tenancy's transfer fee, `t`).
 */
export function buildMemberPayInvoice(o: {
  namespace?: string;
  contract: string;
  payer: string;
  invoice: string;
  wallet: string;
  creator: string;
  network: string;
  token: string;
  amount: string;
  invoiceTenant?: string;
  /** The tenancy (or sub-tenancy) the payer joined, its master state, and the parent's for a sub-tenancy. */
  tenantId: string;
  master: unknown;
  parent?: unknown;
  /** The payer's own stream state (its `tm` record). */
  payerState: unknown;
  expireAt: number;
  now?: number;
}): MembershipTransfer {
  const built = buildMembershipTransfer({
    cryptoTransferId: o.contract,
    namespace: o.namespace ?? 'varnir',
    from: o.payer,
    to: o.creator,
    network: o.network,
    token: o.token,
    amount: o.amount,
    tenantId: o.tenantId,
    master: o.master,
    ...(o.parent !== undefined ? {parent: o.parent} : {}),
    senderState: o.payerState,
    expire: o.expireAt,
    ...(o.now !== undefined ? {now: o.now} : {}),
    ownerExtra: {invoiceId: o.invoice, ref: o.invoice},
  });
  const extra: any = {invoice: {$stream: o.invoice}, wallet: {$stream: o.wallet}};
  if (o.invoiceTenant) extra.invoiceTenant = {$stream: o.invoiceTenant};
  return {...built, tx: {...built.tx, $entry: 'payinvoice', $o: {...built.tx.$o, ...extra}}};
}
