/**
 * The prediction-markets client: `client.markets` on a VarnirClient (the markets SDK design,
 * the Varnir.Markets contract reference).
 *
 * Reads take no key: a tenant's markets, one market with its status (`finality()`, markets-rules.ts), the book, the
 * depth, positions, eligibility. Writes are signed with this client's own identity key and nothing else: a trader's
 * orders, cancel, mint, merge, redeem, dispute, a resolver's vote, and the signed access request to an operator. No
 * method needs a tenant key, a gateway key or Varnir's admin key; operator actions (create, pause, delist) are not here.
 *
 * Before anything is signed, the client refuses what the gateway or the contract would refuse, in their own words
 * (VarnirError 'VALIDATION', text starting "Markets - "); the contract stays the authority and re-checks everything.
 * Ledger writes are stamped with `$expire` before signing and enter at the market's own node (sendToStreamNode), the
 * one the gateways' matches use.
 */
import {randomBytes, bytesToHex} from '@noble/hashes/utils';
import {VarnirError} from './errors.js';
import {gatewayGet} from './gateway-get.js';
import {stampExpiry} from './expiry.js';
import {sendToStreamNode} from './entry-node.js';
import {readStreamsFromNodes, type NodeReadResult} from './node-read.js';
import {contractRef, toRawAmount, type VarnirNetworkConfig} from './networks.js';
import {shardIndexFor, shardStreamId} from './tenant-tag.js';
import {MARKETS_ACCESS_JOIN_PREFIX, marketsAccessMessage} from './markets-access-message.js';
import {parsePlanLimit} from '@varnir/plan-limits';
import {
  buildMarketOrder,
  marketEligibilityKey,
  marketFillFeeBps,
  marketFinality,
  marketOrderHash,
  marketPartyRefusal,
  marketsDirectoryId,
  marketTermsFrom,
  marketTradeBlock,
  readMarketOrder,
  type MarketFinality,
  type MarketOrder,
  type MarketOutcome,
  type MarketTerms,
} from './markets-rules.js';

const HEX64 = /^[0-9a-f]{64}$/;
const DIGITS = /^[0-9]{1,60}$/;
/** A tenant's directory lists at most this many markets (contract LISTED_MAX); more is not read. */
const LISTED_MAX = 50;

/** What the namespace needs from its VarnirClient. The key never leaves the client: only signing callbacks cross. */
export interface MarketsContext {
  readonly config: VarnirNetworkConfig;
  readonly identity: string;
  /** This client's public key ('0x'-hex for secp256k1, '<type>:<base64>' for post-quantum), or null for an API-key-only client. */
  readonly publicKeyHex: string | null;
  /** Signs a ledger payload or an order with the identity key; throws the client's clear error without one. */
  sign(payload: unknown, action: string): string;
  /** Signs a Varnir signed message (signed-message.ts) with the identity key. */
  signMessage(text: string, action: string): string;
  /**
   * How many ledger nodes must agree on a stream before it is believed (node-read.ts). Markets reads use at least 2
   * (capped at the number of nodes), so one lagging or failing node can neither hide a dispute nor fake an absence.
   */
  readonly nodeReadQuorum?: number;
  /** The clock (tests pin it). */
  now?(): number;
}

// ── result types ────────────────────────────────────────────────────────────────

export interface MarketVote {
  identity: string;
  outcome: string;
  evidenceHash: string;
  at: number;
}

/** One market as the ledger holds it, with its status computed exactly as the contract does. */
export interface VarnirMarket {
  marketId: string;
  tenantId: string;
  question: string;
  rules: string;
  /** Trading ends here (ms since epoch); resolver votes / the reporter's proposal open here. */
  closeAt: number;
  /** INVALID by rule from here when unresolved. */
  resolveBy: number;
  createdAt: number | null;
  collateral: {network: string; token: string; decimals: number};
  /** Raw collateral units. `minOrder` is the effective one (caps.minOrder, else one whole token). */
  caps: {minOrder: string; maxOrder: string; maxPerUser: string | null; maxCollateral: string | null};
  /** Jurisdictions this market is limited to (empty: the tenant's rules only). */
  allowJ: string[];
  resolution: {
    kind: 'set' | 'optimistic';
    /** The resolver set (set) or the arbiters (optimistic). */
    resolvers: string[];
    threshold: number | null;
    /** An optimistic market's reporter. */
    reporter: string | null;
    votes: MarketVote[];
    proposal: {outcome: string; at: number; by: string | null; evidenceHash: string | null} | null;
    dispute: {by: string; at: number} | null;
    ruling: {outcome: string} | null;
    /** Raw collateral units of the reporter's and disputer's bonds (optimistic), else null. */
    bond: string | null;
    disputeBond: string | null;
    disputeWindowMs: number;
  };
  finality: MarketFinality;
  /**
   * True when at least two ledger nodes agreed on the market stream (always, unless the network has one node or the
   * client was set to read from one). When false, `finality` came from a single node's read: a lagging node can miss a
   * fresh dispute, so do not treat a `final` from it as confirmed.
   */
  confirmed: boolean;
  /** Why the ledger refuses a trade here for everyone now (the matcher's words), or null when it trades. Null when the tenant could not be read: see `tenantRead`. */
  tradeBlock: string | null;
  /** False when the tenant master could not be read: `tradeBlock` and `fillFeeBps` are then unknown. */
  tenantRead: boolean;
  /** The tenant's fill fee a taker pays, basis points of its collateral leg; null when unknown (tenant unread or its rate malformed). */
  fillFeeBps: number | null;
  pausedAt: number | null;
  /** Collateral locked behind the pairs, raw units; null when absent. */
  locked: string | null;
  supply: {yes: string; no: string} | null;
  settled: {outcome: string; at: number} | null;
  /** Who listed it (the tenant or its market desk), when recorded. */
  createdBy: string | null;
}

export interface MarketList {
  tenantId: string;
  markets: VarnirMarket[];
  /** Listed ids that could not be read as markets right now (the list is then partial). */
  unreadable: string[];
}

/** A resting market order as a gateway's `/markets/book/<id>` serves it. */
export interface MarketBookEntry {
  order: MarketOrder;
  orderHash: string;
  sig: string;
  receivedAt: number;
  /** Shares still open, raw units. */
  remainingShares: string;
  /** The order's price on the YES line (a NO order at q is 100 - q). */
  yesPrice: number;
  direction: 'bid' | 'ask';
}

export interface MarketDepthLevel {
  yesPrice: number;
  /** Raw units. */
  shares: string;
  orders: number;
}

export interface MarketDepth {
  marketId: string;
  /** Buy YES (and sell NO), highest first. */
  bids: MarketDepthLevel[];
  /** Sell YES (and buy NO), lowest first. */
  asks: MarketDepthLevel[];
  /** Best YES bid / ask in cents, or null when that side is empty. */
  bestBid: number | null;
  bestAsk: number | null;
}

export interface MarketPosition {
  marketId: string;
  identity: string;
  /** Raw units of YES and NO held. */
  yes: string;
  no: string;
  /** The identity's balance of the market's collateral partition, raw units; null when the market was not read. */
  collateralBalance: string | null;
}

export interface MarketEligibility {
  tenantId: string;
  identity: string;
  /** The record the tenant issued (`el[...]` on the identity stream), or null. */
  record: {tier: string; j: string; issued: number | null; expires: number | null; epoch: number | null; limit: string | null} | null;
  /** Null when this identity may trade this tenant's markets now; else the contract's reason. */
  tradeRefusal: string | null;
}

export type MarketOrderStatus =
  | {state: 'resting'; filledShares: string}
  | {state: 'refused'; reason: string; at: number | null}
  | {state: 'not-present'};

export interface MarketOrderOptions {
  marketId: string;
  side: 'buy' | 'sell';
  outcome: 'yes' | 'no';
  /** Shares as a human decimal of the collateral token: one share pays one whole token on a win. Multiple of 100 raw units. */
  shares: string | number;
  /** Whole cents, 1 to 99. */
  priceCents: number;
  /** Expiry, ms since epoch; default the market's close. At most a day after it. */
  expireMs?: number;
  /** The most this order pays as a taker (bps of its collateral leg); default the tenant's current fill rate. */
  maxFeeBps?: number;
  /** Hex salt; the same salt with the same terms reproduces the same orderHash (idempotent re-post). Default random. */
  salt?: string;
}

export interface SignedMarketOrder {
  order: MarketOrder;
  sig: string;
  orderHash: string;
}

export interface PlacedMarketOrder extends SignedMarketOrder {
  status: 'posted';
  /** How many gateways booked it (at least one). */
  acceptedBy: number;
  /** Raw collateral this order commits at its own price (a buy), or 0 for a sell. Excludes the taker fee. */
  cost: string;
}

export interface MarketsAccessOptions {
  /** The operator's tenant gateway, https (http only for localhost). */
  gatewayUrl: string;
  tenantId: string;
  /** The operator name as its public config shows it; default "this operator", which every gateway accepts. */
  operator?: string;
}

// ── helpers ─────────────────────────────────────────────────────────────────────

const num = (v: unknown): number | null => (Number.isSafeInteger(v) ? (v as number) : null);
const raw = (v: unknown): string | null => (typeof v === 'string' && DIGITS.test(v) ? v : typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? String(v) : null);

function requireHex64(name: string, v: unknown): string {
  if (typeof v !== 'string' || !HEX64.test(v)) throw new VarnirError('VALIDATION', `${name} must be a 64-character lowercase hex id.`);
  return v;
}

function safeGatewayUrl(url: string): string {
  const u = String(url ?? '').replace(/\/+$/, '');
  if (/^https:\/\/[^\s/?#]+(\/[^\s?#]*)?$/.test(u) || /^http:\/\/(localhost|127\.0\.0\.1)(:[0-9]+)?(\/[^\s?#]*)?$/.test(u)) return u;
  throw new VarnirError('VALIDATION', 'gatewayUrl must be the operator gateway over https (http only for localhost).');
}

/** A market stream read into the public shape. Null when `state` is not the market `id`. */
export function readVarnirMarket(id: string, state: unknown, master: unknown, now: number, confirmed = true): VarnirMarket | null {
  const terms = marketTermsFrom(id, state);
  if (!terms) return null;
  const s = state as Record<string, any>;
  const r = s.resolution && typeof s.resolution === 'object' ? s.resolution : {};
  const votes = r.votes && typeof r.votes === 'object' ? r.votes : {};
  const p = r.proposal && typeof r.proposal === 'object' ? r.proposal : null;
  const d = r.dispute && typeof r.dispute === 'object' ? r.dispute : null;
  const settled = s.settled && typeof s.settled === 'object' && typeof s.settled.outcome === 'string' ? {outcome: s.settled.outcome, at: num(s.settled.at) ?? 0} : null;
  const tenantRead = !!master && typeof master === 'object';
  return {
    marketId: id,
    tenantId: terms.tenantId,
    question: typeof s.question === 'string' ? s.question : '',
    rules: typeof s.rules === 'string' ? s.rules : '',
    closeAt: terms.closeAt,
    resolveBy: terms.resolveBy,
    createdAt: num(s.createdAt),
    collateral: terms.collateral,
    caps: {minOrder: terms.minOrder.toString(), maxOrder: terms.maxOrder.toString(), maxPerUser: terms.maxPerUser === null ? null : terms.maxPerUser.toString(), maxCollateral: raw(s.caps?.maxCollateral)},
    allowJ: Array.isArray(s.allowJ) ? s.allowJ.filter((x: unknown): x is string => typeof x === 'string') : [],
    resolution: {
      kind: r.kind === 'optimistic' ? 'optimistic' : 'set',
      resolvers: terms.resolvers,
      threshold: num(r.threshold),
      reporter: terms.reporter,
      votes: Object.keys(votes)
        .filter((k) => votes[k] && typeof votes[k] === 'object' && typeof votes[k].outcome === 'string')
        .map((k) => ({identity: k, outcome: votes[k].outcome, evidenceHash: typeof votes[k].evidenceHash === 'string' ? votes[k].evidenceHash : '', at: num(votes[k].at) ?? 0}))
        .sort((a, b) => a.at - b.at || (a.identity < b.identity ? -1 : 1)),
      proposal: p && typeof p.outcome === 'string' ? {outcome: p.outcome, at: num(p.at) ?? 0, by: typeof p.by === 'string' ? p.by : null, evidenceHash: typeof p.evidenceHash === 'string' ? p.evidenceHash : null} : null,
      dispute: d && typeof d.by === 'string' ? {by: d.by, at: num(d.at) ?? 0} : null,
      ruling: r.ruling && typeof r.ruling === 'object' && typeof r.ruling.outcome === 'string' ? {outcome: r.ruling.outcome} : null,
      bond: raw(r.bond),
      disputeBond: raw(r.disputeBond),
      disputeWindowMs: num(r.disputeWindowMs) ?? 0,
    },
    finality: marketFinality(s as {closeAt: number; resolveBy: number}, now),
    confirmed,
    tradeBlock: tenantRead ? marketTradeBlock(s, master, now) : null,
    tenantRead,
    fillFeeBps: tenantRead ? marketFillFeeBps(master) : null,
    pausedAt: num(s.pausedAt),
    locked: raw(s.locked),
    supply: s.supply && raw(s.supply.yes) !== null && raw(s.supply.no) !== null ? {yes: raw(s.supply.yes)!, no: raw(s.supply.no)!} : null,
    settled,
    createdBy: terms.createdBy,
  };
}

function positionFrom(state: any, marketId: string): {yes: string; no: string} {
  const p = state?.mkt?.[marketId];
  return {yes: raw(p?.y) ?? '0', no: raw(p?.n) ?? '0'};
}

// ── the namespace ───────────────────────────────────────────────────────────────

export class VarnirMarkets {
  constructor(private readonly ctx: MarketsContext) {}

  private now(): number {
    return this.ctx.now ? this.ctx.now() : Date.now();
  }

  /** The configured Varnir.Markets id, or a clear error naming what to set (as the swap methods do). */
  private requireContract(action: string): string {
    const id = this.ctx.config.contracts.markets;
    if (!id) {
      throw new Error(`This network has no Varnir.Markets contract configured (config.contracts.markets). Set its id in networks.ts (or endpoints.contracts.markets) before ${action}.`);
    }
    return id;
  }

  // ── reads ──

  /** The node quorum markets reads use: at least 2, at most the number of nodes. */
  private readQuorum(): number {
    const nodes = this.ctx.config.ledgerNodes.length;
    return Math.max(1, Math.min(nodes, Math.max(2, this.ctx.nodeReadQuorum ?? 2)));
  }

  /** Whether reads are agreed by more than one node (see VarnirMarket.confirmed). */
  private confirmedReads(): boolean {
    return this.readQuorum() >= 2;
  }

  /** Ledger stream documents straight from the nodes, agreed by readQuorum() of them (node-read.ts), per id. */
  private async readStreamResults(ids: string[]): Promise<Map<string, NodeReadResult>> {
    for (const id of ids) requireHex64('stream id', id);
    return readStreamsFromNodes(this.ctx.config.ledgerNodes, ids, {quorum: this.readQuorum()});
  }

  /**
   * One ledger stream document, read from the nodes and agreed by readQuorum() of them. Null ONLY when that many nodes
   * agree the stream does not exist. A read that reaches no agreement (nodes down, timing out, lagging behind each
   * other) throws NODE_UNREACHABLE with the cause: an outage never looks like "no market", "no position" or "no record".
   */
  private async readStream(id: string): Promise<Record<string, any> | null> {
    const r = (await this.readStreamResults([id])).get(id);
    if (!r || !r.ok) throw new VarnirError('NODE_UNREACHABLE', `Could not read stream ${id} from the ledger: ${r && !r.ok ? r.reason : 'no answer'}`);
    return r.doc as Record<string, any> | null;
  }

  /** A market and its tenant master, read once each. Throws NOT_FOUND when the id is not a market. */
  private async readMarketAndMaster(marketId: string): Promise<{state: Record<string, any>; terms: MarketTerms; master: Record<string, any> | null}> {
    requireHex64('marketId', marketId);
    const state = await this.readStream(marketId);
    const terms = state ? marketTermsFrom(marketId, state) : null;
    if (!state || !terms) throw new VarnirError('NOT_FOUND', `${marketId} is not a market on this network.`);
    // A master that cannot be read is null (tenantRead false); every write that needs it refuses on null.
    const master = await this.readStream(terms.tenantId).catch(() => null);
    return {state, terms, master};
  }

  /** The markets a tenant lists (its directory), each read from the ledger with its status. */
  async listMarkets(tenantId: string): Promise<MarketList> {
    requireHex64('tenantId', tenantId);
    const [dir, master] = await Promise.all([this.readStream(marketsDirectoryId(tenantId)), this.readStream(tenantId).catch(() => null)]);
    if (!dir) return {tenantId, markets: [], unreadable: []};
    if (dir.kind !== 'varnir.markets.dir' || dir.tenantId !== tenantId || !Array.isArray(dir.listed)) {
      throw new VarnirError('CONTRACT_REJECTED', `The markets directory of tenant ${tenantId} is not in the expected shape.`);
    }
    const ids = (dir.listed as unknown[]).filter((x): x is string => typeof x === 'string' && HEX64.test(x)).slice(0, LISTED_MAX);
    const now = this.now();
    const results = ids.length ? await this.readStreamResults(ids) : new Map<string, NodeReadResult>();
    const read = ids.map((id) => {
      const r = results.get(id);
      return r && r.ok ? readVarnirMarket(id, r.doc, master, now, this.confirmedReads()) : null;
    });
    const markets: VarnirMarket[] = [];
    const unreadable: string[] = [];
    read.forEach((m, i) => (m ? markets.push(m) : unreadable.push(ids[i]!)));
    return {tenantId, markets, unreadable};
  }

  /** One market with its status, resolution trail and whether it trades now; null when the id is not a market. */
  async getMarket(marketId: string): Promise<VarnirMarket | null> {
    requireHex64('marketId', marketId);
    const state = await this.readStream(marketId);
    if (!state || !marketTermsFrom(marketId, state)) return null;
    const master = await this.readStream(state.tenantId).catch(() => null);
    return readVarnirMarket(marketId, state, master, this.now(), this.confirmedReads());
  }

  /** The first gateway's `status: ok` answer for a markets route. */
  private async marketsGet<T>(path: string): Promise<T> {
    let refusal: string | null = null;
    let lastError: unknown = null;
    for (const g of this.ctx.config.gateways) {
      try {
        const body = await gatewayGet<any>([g], path);
        if (body && typeof body === 'object' && body.status === 'ok') return body as T;
        refusal = body && typeof body === 'object' && typeof body.error === 'string' ? body.error : `gateway ${path} answered without a result`;
      } catch (e) {
        lastError = e;
      }
    }
    // A gateway that answered with a refusal says more than one that did not answer at all.
    if (refusal !== null) throw new VarnirError('CONTRACT_REJECTED', refusal);
    throw new VarnirError('NODE_UNREACHABLE', `No gateway answered ${path}: ${lastError instanceof Error ? lastError.message : String(lastError)}`);
  }

  /** The resting orders of one market (signed orders with their open shares), oldest first. */
  async getOrderBook(marketId: string): Promise<MarketBookEntry[]> {
    requireHex64('marketId', marketId);
    const body = await this.marketsGet<{orders?: unknown}>(`/markets/book/${marketId}`);
    return Array.isArray(body.orders) ? (body.orders as MarketBookEntry[]) : [];
  }

  /** The book as YES-line price levels, with the best bid and ask. */
  async getDepth(marketId: string): Promise<MarketDepth> {
    requireHex64('marketId', marketId);
    const body = await this.marketsGet<{bids?: unknown; asks?: unknown}>(`/markets/depth/${marketId}`);
    const levels = (list: unknown): MarketDepthLevel[] =>
      (Array.isArray(list) ? list : [])
        .map((l: any) => ({yesPrice: Number(l?.yesPrice), shares: raw(l?.shares) ?? '0', orders: Number.isSafeInteger(l?.orders) ? l.orders : 0}))
        .filter((l) => Number.isInteger(l.yesPrice) && l.yesPrice >= 1 && l.yesPrice <= 99 && l.shares !== '0');
    const bids = levels(body.bids).sort((a, b) => b.yesPrice - a.yesPrice);
    const asks = levels(body.asks).sort((a, b) => a.yesPrice - b.yesPrice);
    return {marketId, bids, asks, bestBid: bids[0]?.yesPrice ?? null, bestAsk: asks[0]?.yesPrice ?? null};
  }

  /** The fills one gateway heard since it started, newest first (each with its umid, to check on the ledger). */
  async getTrades(marketId: string): Promise<unknown[]> {
    requireHex64('marketId', marketId);
    const body = await this.marketsGet<{trades?: unknown}>(`/markets/trades/${marketId}`);
    return Array.isArray(body.trades) ? body.trades : [];
  }

  /** YES and NO held in one market, and the collateral balance (this identity by default). */
  async getPosition(marketId: string, identity: string = this.ctx.identity): Promise<MarketPosition> {
    requireHex64('identity', identity);
    const [{terms}, user] = await Promise.all([this.readMarketAndMaster(marketId), this.readStream(identity)]);
    const {yes, no} = positionFrom(user, marketId);
    const bal = user?.layer2?.[terms.collateral.network]?.[terms.collateral.token]?.balance;
    return {marketId, identity, yes, no, collateralBalance: raw(bal) ?? '0'};
  }

  /** Every market this identity holds a position in (the contract keeps at most 50). */
  async listPositions(identity: string = this.ctx.identity): Promise<MarketPosition[]> {
    requireHex64('identity', identity);
    const user = await this.readStream(identity);
    const mkt = user?.mkt && typeof user.mkt === 'object' && !Array.isArray(user.mkt) ? user.mkt : {};
    return Object.keys(mkt)
      .filter((id) => HEX64.test(id))
      .map((id) => ({marketId: id, identity, ...positionFrom(user, id), collateralBalance: null}));
  }

  /**
   * This identity's eligibility record of a tenant and whether it may trade there now (the contract's gate steps 3-4;
   * with `marketId`, that market's own jurisdiction list too). Tenants decide who gets a record (invite, request, open:
   * see joinMarkets); this only reads it.
   */
  async getEligibility(tenantId: string, opts: {marketId?: string; identity?: string} = {}): Promise<MarketEligibility> {
    requireHex64('tenantId', tenantId);
    const identity = requireHex64('identity', opts.identity ?? this.ctx.identity);
    const [master, user, market] = await Promise.all([this.readStream(tenantId), this.readStream(identity), opts.marketId ? this.readMarketAndMaster(opts.marketId).then((m) => m.state) : Promise.resolve(null)]);
    if (market && market.tenantId !== tenantId) throw new VarnirError('VALIDATION', `Market ${opts.marketId} belongs to another tenant.`);
    const el = user?.el?.[marketEligibilityKey(tenantId, identity)];
    const record =
      el && typeof el === 'object'
        ? {tier: String(el.tier ?? ''), j: String(el.j ?? ''), issued: num(el.issued), expires: num(el.expires), epoch: num(el.epoch), limit: typeof el.limit === 'string' ? el.limit : null}
        : null;
    const tradeRefusal = master ? marketPartyRefusal(market ? (market as {tenantId: string; allowJ?: unknown}) : null, master, tenantId, identity, user ?? {}, this.now(), 'The user') : 'Markets - the tenant could not be read';
    return {tenantId, identity, record, tradeRefusal};
  }

  /** This identity's resting orders in one market. */
  async listMyOrders(marketId: string): Promise<Array<MarketBookEntry & {kind: 'market'}>> {
    return (await this.getOrderBook(marketId))
      .filter((o) => o.order?.maker === this.ctx.identity && readMarketOrder(o.order) !== null)
      .map((o) => ({...o, kind: 'market' as const}));
  }

  /**
   * One order's standing on the gateways (`POST /order/status`): resting (with the shares filled so far), refused
   * with the ledger's reason, or not present. The first gateway that knows the order answers; not-present only when
   * none does.
   */
  async getOrderStatus(orderHash: string): Promise<MarketOrderStatus> {
    return orderStatusFromGateways(this.ctx.config.gateways, orderHash);
  }

  // ── writes: a trader ──

  /**
   * Builds and signs a market order with this identity's key, after checking it against the market as the gateway's
   * intake would: the order's own terms (price 1-99, size a multiple of 100 raw units within minOrder and maxOrder,
   * expiry within a day of the close, a fee cap naming the market's tenant), the market trading now, this identity not
   * one of its resolvers, reporter or desk, and holding a current trade record of the tenant. Posts nothing.
   */
  async signOrder(opts: MarketOrderOptions): Promise<SignedMarketOrder> {
    const contract = this.requireContract('signing market orders');
    const {state, terms, master} = await this.readMarketAndMaster(opts.marketId);
    const now = this.now();
    if (!master) throw new VarnirError('NODE_UNREACHABLE', "Could not read the market's tenant to check the order.");
    const block = marketTradeBlock(state, master, now);
    if (block) throw new VarnirError('VALIDATION', block);
    const me = this.ctx.identity;
    this.refuseOwnRoles(terms, 'trade');
    const user = await this.readStream(me);
    const party = marketPartyRefusal(state as {tenantId: string; allowJ?: unknown}, master, terms.tenantId, me, user ?? {}, now, 'The maker');
    if (party) throw new VarnirError('VALIDATION', party);
    let shares: bigint;
    try {
      shares = BigInt(toRawAmount(opts.shares, terms.collateral.decimals));
    } catch (e) {
      throw new VarnirError('VALIDATION', `shares: ${e instanceof Error ? e.message : String(e)}`);
    }
    const rate = marketFillFeeBps(master);
    if (opts.maxFeeBps === undefined && rate === null) {
      throw new VarnirError('VALIDATION', "The tenant's market.fill rate cannot be read (malformed): pass maxFeeBps to say the most this order may pay as a taker.");
    }
    const maxBps = opts.maxFeeBps ?? (rate as number);
    if (!Number.isInteger(maxBps) || maxBps < 0 || maxBps > 10000) throw new VarnirError('VALIDATION', 'Markets - Order fee.maxBps must be a whole number from 0 to 10000');
    let salt: string;
    if (opts.salt !== undefined) {
      if (!/^[0-9a-fA-F]{1,64}$/.test(opts.salt)) throw new VarnirError('VALIDATION', 'salt must be 1 to 64 hex characters when supplied.');
      salt = opts.salt;
    } else {
      salt = bytesToHex(randomBytes(16));
    }
    const order = buildMarketOrder(
      {maker: me, side: opts.side, outcome: opts.outcome, shares, priceCents: opts.priceCents, expire: opts.expireMs ?? terms.closeAt, salt, maxBps, namespace: this.ctx.config.namespace, contract},
      terms,
      now,
    );
    const sig = this.ctx.sign(order, 'signOrder');
    return {order, sig, orderHash: marketOrderHash(order)};
  }

  /** signOrder, then postOrder: the usual way to trade. A taker order fills at once against what rests; the rest rests. */
  async placeOrder(opts: MarketOrderOptions): Promise<PlacedMarketOrder> {
    const signed = await this.signOrder(opts);
    const {acceptedBy} = await this.postOrder(signed);
    const read = readMarketOrder(signed.order);
    const cost = read && read.side === 'buy' ? signed.order.give.amount : '0';
    return {...signed, status: 'posted', acceptedBy, cost};
  }

  /**
   * Posts a signed market order to every gateway's `POST /order`; accepted when at least one books it. A refusal is
   * the gateway's own words: thrown as it is when every gateway gave the same one (CONTRACT_REJECTED), PLAN_LIMIT for
   * the open-orders plan cap. None accepting and any gateway not answering is NODE_UNREACHABLE, not retryable: that
   * one may have booked it, and placing the order again signs a second one (a plan cap another gave is its `cause`). The hash is recomputed here and must match.
   */
  async postOrder(signed: SignedMarketOrder): Promise<{acceptedBy: number}> {
    if (marketOrderHash(signed.order) !== signed.orderHash) throw new VarnirError('VALIDATION', 'orderHash does not match order');
    const body = JSON.stringify({order: signed.order, sig: signed.sig, orderHash: signed.orderHash});
    const answers = await Promise.all(
      this.ctx.config.gateways.map(async (g): Promise<{ok: true} | {ok: false; reason: string; planLimit?: ReturnType<typeof parsePlanLimit>; transport: boolean}> => {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 20_000);
        try {
          // text/plain: a CORS-simple request (no preflight), as postOrder and gatewayPost do.
          const res = await fetch(`${g.replace(/\/$/, '')}/order`, {method: 'POST', headers: {'content-type': 'text/plain'}, body, signal: controller.signal});
          const text = await res.text();
          let parsed: any = null;
          try {
            parsed = JSON.parse(text);
          } catch {
            parsed = null;
          }
          if (parsed && parsed.status === 'ok') return {ok: true};
          if (parsed && parsed.status === 'fail') {
            return {ok: false, reason: typeof parsed.error === 'string' ? parsed.error : 'order rejected', planLimit: parsePlanLimit(parsed), transport: false};
          }
          return {ok: false, reason: `gateway /order responded ${res.status}`, transport: true};
        } catch (e) {
          return {ok: false, reason: e instanceof Error ? e.message : String(e), transport: true};
        } finally {
          clearTimeout(timer);
        }
      }),
    );
    const acceptedBy = answers.filter((a) => a.ok).length;
    if (acceptedBy > 0) return {acceptedBy};
    const refused = answers.filter((a): a is {ok: false; reason: string; planLimit?: ReturnType<typeof parsePlanLimit>; transport: boolean} => !a.ok);
    if (refused.length === 0) throw new VarnirError('NODE_UNREACHABLE', 'No gateway to post the market order to.', {retryable: true});
    const plan = refused.find((a) => a.planLimit)?.planLimit;
    const planRefusal = plan ? new VarnirError('PLAN_LIMIT', plan.error, {planLimit: plan}) : undefined;
    if (refused.some((a) => a.transport)) {
      const reasons = refused.map((a) => a.reason).join('; ');
      throw new VarnirError('NODE_UNREACHABLE', `The market order may be resting: not every gateway answered. Check your open orders before placing it again. ${reasons}`, {
        retryable: false,
        cause: planRefusal,
      });
    }
    if (planRefusal) throw planRefusal;
    const reasons = [...new Set(refused.map((a) => a.reason))];
    throw new VarnirError('CONTRACT_REJECTED', reasons.length === 1 ? reasons[0]! : `No gateway accepted the market order: ${reasons.join('; ')}`);
  }

  /**
   * Cancels one of this identity's market orders on the ledger (Varnir.Markets `cancel`, which takes the whole signed
   * order so its marker can be pruned later), then asks every gateway to drop it (best effort; their sweep is the
   * backstop). Given only a hash, the order is found in the gateways' book. Never gated by the tenant.
   */
  async cancelOrder(orderOrHash: SignedMarketOrder | MarketOrder | string): Promise<{umid: string; orderHash: string}> {
    const contract = this.requireContract('cancelling market orders');
    let order: MarketOrder;
    if (typeof orderOrHash === 'string') {
      requireHex64('orderHash', orderOrHash);
      const found = await findOrderInBook(this.ctx.config.gateways, orderOrHash);
      if (!found) throw new VarnirError('NOT_FOUND', `Order ${orderOrHash} is not on any gateway's book: pass the signed order to cancel it.`);
      order = found as MarketOrder;
    } else {
      order = 'order' in orderOrHash && 'sig' in orderOrHash ? orderOrHash.order : (orderOrHash as MarketOrder);
    }
    // Varnir.Markets cancel marks `mko[hash]`; an exchange order's marker is Varnir.Swap's `orders[hash]`, which this
    // would never touch: the ledger would accept it and the exchange order would stay live.
    if (readMarketOrder(order) === null) throw new VarnirError('VALIDATION', NOT_A_MARKET_ORDER);
    if (order.maker !== this.ctx.identity) throw new VarnirError('VALIDATION', 'Markets - the order does not name this maker');
    const orderHash = marketOrderHash(order);
    const umid = await this.submit(contract, 'cancel', {i: {maker: {$stream: this.ctx.identity, order}}}, 'cancelOrder');
    await Promise.allSettled(
      this.ctx.config.gateways.map(async (g) => {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 10_000);
        try {
          await fetch(`${g.replace(/\/$/, '')}/order/prune`, {method: 'POST', headers: {'content-type': 'text/plain'}, body: JSON.stringify({orderHash}), signal: controller.signal});
        } finally {
          clearTimeout(timer);
        }
      }),
    );
    return {umid, orderHash};
  }

  /** The raw share amount of `amount` (a human decimal of the collateral), checked against the step and the market's caps. */
  private pairAmount(amount: string | number, terms: MarketTerms, checkCaps: boolean): string {
    let rawAmount: bigint;
    try {
      rawAmount = BigInt(toRawAmount(amount, terms.collateral.decimals));
    } catch (e) {
      throw new VarnirError('VALIDATION', `amount: ${e instanceof Error ? e.message : String(e)}`);
    }
    if (rawAmount % BigInt(100) !== BigInt(0)) throw new VarnirError('VALIDATION', 'Markets - amount must be a multiple of 100 raw units');
    if (checkCaps && rawAmount > terms.maxOrder) throw new VarnirError('VALIDATION', `Markets - ${rawAmount} is above this market's maxOrder (${terms.maxOrder})`);
    if (checkCaps && rawAmount < terms.minOrder) throw new VarnirError('VALIDATION', `Markets - ${rawAmount} is below this market's minOrder (${terms.minOrder})`);
    return rawAmount.toString();
  }

  /**
   * Locks `amount` of the market's collateral for `amount` YES and `amount` NO (Varnir.Markets `mintPair`). Trading
   * rules apply (the market trades now, this identity holds a trade record, is not a resolver), checked here first.
   */
  async mintPair(opts: {marketId: string; amount: string | number}): Promise<{umid: string}> {
    const contract = this.requireContract('minting pairs');
    const {state, terms, master} = await this.readMarketAndMaster(opts.marketId);
    if (!master) throw new VarnirError('NODE_UNREACHABLE', "Could not read the market's tenant.");
    const amount = this.pairAmount(opts.amount, terms, true);
    const now = this.now();
    const block = marketTradeBlock(state, master, now);
    if (block) throw new VarnirError('VALIDATION', block);
    this.refuseOwnRoles(terms, 'trade');
    const user = await this.readStream(this.ctx.identity);
    const party = marketPartyRefusal(state as {tenantId: string; allowJ?: unknown}, master, terms.tenantId, this.ctx.identity, user ?? {}, now, 'The user');
    if (party) throw new VarnirError('VALIDATION', party);
    const shard = this.shardOf(terms.tenantId, master);
    const umid = await this.submit(contract, 'mintPair', {i: {owner: {$stream: this.ctx.identity, amount}}, o: {market: {$stream: opts.marketId}, tenant: {$stream: shard}}, r: {tenant: terms.tenantId}}, 'mintPair');
    return {umid};
  }

  /** Burns `amount` YES and `amount` NO for `amount` collateral (`mergePair`). Never gated; refused once the market is final (redeem then). */
  async mergePair(opts: {marketId: string; amount: string | number}): Promise<{umid: string}> {
    const contract = this.requireContract('merging pairs');
    const {state, terms} = await this.readMarketAndMaster(opts.marketId);
    const amount = this.pairAmount(opts.amount, terms, false);
    if (marketFinality(state as {closeAt: number; resolveBy: number}, this.now()).state === 'final') throw new VarnirError('VALIDATION', 'Markets - the market is final: redeem instead of merging');
    const umid = await this.submit(contract, 'mergePair', {i: {owner: {$stream: this.ctx.identity, amount}}, o: {market: {$stream: opts.marketId}}}, 'mergePair');
    return {umid};
  }

  /** Burns every YES and NO this identity holds in a FINAL market and pays the outcome from the locked collateral (`redeem`). */
  async redeem(marketId: string): Promise<{umid: string}> {
    const contract = this.requireContract('redeeming');
    const {state} = await this.readMarketAndMaster(marketId);
    if (marketFinality(state as {closeAt: number; resolveBy: number}, this.now()).state !== 'final') throw new VarnirError('VALIDATION', 'Markets - the market is not final yet');
    const user = await this.readStream(this.ctx.identity);
    const pos = positionFrom(user, marketId);
    if (pos.yes === '0' && pos.no === '0') throw new VarnirError('VALIDATION', 'Markets - nothing to redeem in this market');
    const umid = await this.submit(contract, 'redeem', {i: {owner: {$stream: this.ctx.identity}}, o: {market: {$stream: marketId}}}, 'redeem');
    return {umid};
  }

  /**
   * Disputes the reporter's proposal on an OPTIMISTIC market inside its challenge window, posting the market's
   * dispute bond from this identity's collateral (`dispute`). Needs a current record of the tenant or a position.
   */
  async dispute(marketId: string): Promise<{umid: string}> {
    const contract = this.requireContract('disputing');
    const {state, terms, master} = await this.readMarketAndMaster(marketId);
    if (!master) throw new VarnirError('NODE_UNREACHABLE', "Could not read the market's tenant.");
    const r = state.resolution ?? {};
    if (r.kind !== 'optimistic') throw new VarnirError('VALIDATION', 'Markets - this market resolves by its resolver set: there is nothing to dispute');
    const p = r.proposal;
    if (!p || typeof p !== 'object') throw new VarnirError('VALIDATION', 'Markets - there is no proposal to dispute');
    const windowMs = Number.isSafeInteger(r.disputeWindowMs) ? r.disputeWindowMs : 0;
    if (this.now() >= Number(p.at) + windowMs) throw new VarnirError('VALIDATION', 'Markets - the dispute window has closed');
    this.refuseOwnRoles(terms, 'dispute');
    const shard = this.shardOf(terms.tenantId, master);
    const umid = await this.submit(contract, 'dispute', {i: {disputer: {$stream: this.ctx.identity}}, o: {market: {$stream: marketId}, tenant: {$stream: shard}}, r: {tenant: terms.tenantId}}, 'dispute');
    return {umid};
  }

  // ── writes: a resolver ──

  /**
   * A resolver's one vote on a SET market (`resolveVote`), between the close and resolveBy, signed with the resolver
   * identity's own stake-100 owner key. `evidenceHash` is 64 lowercase hex (for example sha256 of the source's answer).
   */
  async resolveVote(opts: {marketId: string; outcome: MarketOutcome; evidenceHash: string}): Promise<{umid: string}> {
    const contract = this.requireContract('voting');
    if (opts.outcome !== 'YES' && opts.outcome !== 'NO' && opts.outcome !== 'INVALID') throw new VarnirError('VALIDATION', 'Markets - outcome must be YES, NO or INVALID');
    if (typeof opts.evidenceHash !== 'string' || !HEX64.test(opts.evidenceHash)) throw new VarnirError('VALIDATION', 'Markets - evidenceHash must be 64 lower-case hex');
    const {state, terms} = await this.readMarketAndMaster(opts.marketId);
    const r = state.resolution ?? {};
    if (r.kind !== 'set') throw new VarnirError('VALIDATION', 'Markets - this market resolves by its reporter; arbiters use arbitrate');
    if (terms.resolvers.indexOf(this.ctx.identity) < 0) throw new VarnirError('VALIDATION', 'Markets - this identity is not a resolver of this market');
    if (r.votes && r.votes[this.ctx.identity] !== undefined) throw new VarnirError('ALREADY_SETTLED', 'Markets - this resolver has already voted');
    const now = this.now();
    if (now < terms.closeAt) throw new VarnirError('VALIDATION', 'Markets - voting opens when the market closes');
    if (now >= terms.resolveBy) throw new VarnirError('VALIDATION', 'Markets - voting has ended: the market is INVALID by rule');
    if (state.settled || r.proposal) throw new VarnirError('ALREADY_SETTLED', 'Markets - the market is already resolved');
    const umid = await this.submit(contract, 'resolveVote', {i: {resolver: {$stream: this.ctx.identity, outcome: opts.outcome, evidenceHash: opts.evidenceHash}}, o: {market: {$stream: opts.marketId}}}, 'resolveVote');
    return {umid};
  }

  // ── access to an operator's markets ──

  /**
   * Asks an operator for access to its markets, or (already holding its record) agrees that this identity's activity
   * shows on its scanner: a signed message (MARKETS_ACCESS_JOIN_PREFIX ...) posted to the operator's gateway. The
   * operator's mode decides: `invite` refuses (the operator gives access), `request` answers `pending`, `open` enrols
   * (`enrolled`); a current record answers `eligible`. Refusals are the gateway's own words.
   *
   * No answer is NODE_UNREACHABLE, retryable, for this and leaveMarkets: asking again answers `eligible` (or `pending`)
   * once the first request was taken, and leaving again answers `left`.
   */
  async joinMarkets(opts: MarketsAccessOptions): Promise<{status: string}> {
    return this.access(opts, 'join');
  }

  /** Withdraws the consent joinMarkets gave (a signed leave). It does not remove the eligibility record. */
  async leaveMarkets(opts: MarketsAccessOptions): Promise<{status: string}> {
    return this.access(opts, 'leave');
  }

  private async access(opts: MarketsAccessOptions, action: 'join' | 'leave'): Promise<{status: string}> {
    const gateway = safeGatewayUrl(opts.gatewayUrl);
    const tenant = requireHex64('tenantId', opts.tenantId);
    const operator = opts.operator ?? 'this operator';
    const publicKey = this.ctx.publicKeyHex;
    if (!publicKey) throw new Error(`${action === 'join' ? 'joinMarkets' : 'leaveMarkets'} signs with this identity's own key: construct the client with privateKeyHex.`);
    // The gateway rebuilds the signed text with ITS tenant id, so a wrong tenantId would only come back as "not signed
    // by one of this identity's own keys" (401). Its public /v1/config names the tenant: check it before signing.
    const served = await gatewayTenantId(gateway);
    if (served !== null && served !== tenant) {
      throw new VarnirError('VALIDATION', `This gateway serves tenant ${served}, not ${tenant}: pass its own tenantId (or the gateway of tenant ${tenant}).`);
    }
    const fields = {operator, tenant, identity: this.ctx.identity, nonce: bytesToHex(randomBytes(16)), at: this.now()};
    const message = marketsAccessMessage(fields, action);
    // The fixed first line is what a wallet recognises; the message builder owns it.
    if (action === 'join' && !message.startsWith(MARKETS_ACCESS_JOIN_PREFIX)) throw new Error('markets access message has an unexpected form');
    const signature = this.ctx.signMessage(message, action === 'join' ? 'joinMarkets' : 'leaveMarkets');
    const path = action === 'join' ? '/v1/markets/access' : '/v1/markets/access/leave';
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 20_000);
    let res: Response;
    try {
      res = await fetch(`${gateway}${path}`, {
        method: 'POST',
        headers: {'content-type': 'application/json'},
        body: JSON.stringify({identity: this.ctx.identity, nonce: fields.nonce, at: fields.at, signature, publicKey, operator}),
        signal: controller.signal,
      });
    } catch (e) {
      throw new VarnirError('NODE_UNREACHABLE', `The operator gateway did not answer: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      clearTimeout(timer);
    }
    let body: any = null;
    try {
      body = await res.json();
    } catch {
      body = null;
    }
    if (res.ok && body && typeof body.status === 'string') return {status: body.status};
    let reason = body && typeof body.error === 'string' ? body.error : `the operator gateway answered ${res.status}`;
    // When the tenant could not be checked first, a 401 may also mean the tenantId is not this gateway's.
    if (res.status === 401 && served === null) reason += ` (or tenantId ${tenant} is not the tenant this gateway serves: its /v1/config could not be read to check)`;
    throw new VarnirError(res.status === 401 || res.status === 403 ? 'NOT_OWNER' : res.status === 429 || res.status === 503 ? 'NODE_UNREACHABLE' : 'CONTRACT_REJECTED', reason);
  }

  // ── plumbing ──

  /**
   * The contract's own-role refusals for this identity, in its words: mintPair and match (Varnir.Markets runMintPair:
   * a resolver, the reporter, the listing desk) and dispute (runDispute: the reporter, an arbiter, the tenant, the
   * listing desk). The desk is the identity that listed the market (`createdBy`, when it is not the tenant).
   */
  private refuseOwnRoles(terms: MarketTerms, action: 'trade' | 'dispute'): void {
    const me = this.ctx.identity;
    const isDesk = terms.createdBy !== null && terms.createdBy !== terms.tenantId && terms.createdBy === me;
    const no = (m: string) => new VarnirError('VALIDATION', `Markets - ${m}`);
    if (action === 'trade') {
      if (terms.resolvers.indexOf(me) >= 0) throw no('a resolver may not trade in a market it resolves');
      if (terms.reporter === me) throw no('the reporter may not trade in a market it reports');
      if (isDesk) throw no('the market desk may not trade in a market it listed');
      return;
    }
    if (me === terms.reporter) throw no('the reporter cannot dispute its own proposal');
    if (terms.resolvers.indexOf(me) >= 0) throw no('an arbiter cannot dispute: it rules on the dispute');
    if (me === terms.tenantId) throw no('the tenant cannot dispute its own market');
    if (isDesk) throw no('the market desk cannot dispute a market it listed');
  }

  /** This identity's shard of the tenant (the contract's tenantShardFor under the master's fee config). */
  private shardOf(tenantId: string, master: Record<string, any>): string {
    try {
      return shardStreamId(tenantId, shardIndexFor(this.ctx.identity, master.feeConfig));
    } catch (e) {
      throw new VarnirError('CONTRACT_REJECTED', `Markets - the tenant's shard of this identity cannot be found: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /** Builds, stamps ($expire), signs and sends one Varnir.Markets transaction through the market's entry node. */
  private async submit(contract: string, entry: string, parts: {i: unknown; o?: unknown; r?: unknown}, action: string): Promise<string> {
    // Key order is the signed message: $contract (with the @1 wildcard), $namespace, $entry, $i, then $o and $r.
    const $tx: {$contract: string; $namespace: string; $entry: string; $i: unknown; $o?: unknown; $r?: unknown; $expire?: number} = {
      $contract: contractRef(contract),
      $namespace: this.ctx.config.namespace,
      $entry: entry,
      $i: parts.i,
    };
    if (parts.o !== undefined) $tx.$o = parts.o;
    if (parts.r !== undefined) $tx.$r = parts.r;
    // Time-bound and make the tx unique BEFORE signing - see stampExpiry.
    stampExpiry($tx);
    const tx = {$sigs: {} as Record<string, string>, $tx};
    tx.$sigs[this.ctx.identity] = this.ctx.sign(tx.$tx, action);
    const response = await sendToStreamNode(this.ctx.config.ledgerNodes, tx);
    if (!response.$umid) throw new Error(`The ledger accepted the ${entry} but returned no transaction id to track it by.`);
    return response.$umid;
  }
}

/** How long one gateway may take over `/order/status`, and how long it is waited for before the next is asked too. */
const ORDER_STATUS_TIMEOUT_MS = 6_000;
const ORDER_STATUS_NEXT_MS = 1_000;

type OrderStanding = MarketOrderStatus & {filledWant?: string};

async function askOrderStatus(gateway: string, orderHash: string, signal: AbortSignal): Promise<OrderStanding | null> {
  const res = await fetch(`${gateway.replace(/\/$/, '')}/order/status`, {method: 'POST', headers: {'content-type': 'text/plain'}, body: JSON.stringify({orderHash}), signal});
  const body: any = await res.json().catch(() => null);
  if (!body || body.status !== 'ok') return null;
  if (body.state === 'refused') return {state: 'refused', reason: String(body.reason ?? ''), at: num(body.at)};
  if (body.state === 'resting') {
    return body.filledWant !== undefined ? {state: 'resting', filledShares: '0', filledWant: raw(body.filledWant) ?? '0'} : {state: 'resting', filledShares: raw(body.filledShares) ?? '0'};
  }
  return {state: 'not-present'};
}

/**
 * `POST /order/status` across the gateways: the first that knows the order answers (shared with VarnirClient.getOrderStatus).
 * They are asked in turn, but one that is slow does not hold up the rest: the next is asked as well after a second.
 */
export async function orderStatusFromGateways(gateways: readonly string[], orderHash: string): Promise<OrderStanding> {
  requireHex64('orderHash', orderHash);
  let answered = false;
  let known: OrderStanding | null = null;
  let found!: () => void;
  const whenKnown = new Promise<void>((resolve) => (found = resolve));
  const controllers: AbortController[] = [];
  const ask = async (gateway: string) => {
    const controller = new AbortController();
    controllers.push(controller);
    const timer = setTimeout(() => controller.abort(), ORDER_STATUS_TIMEOUT_MS);
    try {
      const standing = await askOrderStatus(gateway, orderHash, controller.signal);
      if (!standing) return;
      answered = true;
      if (standing.state === 'not-present') return;
      known ??= standing;
      found();
    } catch {
      // the next gateway
    } finally {
      clearTimeout(timer);
    }
  };
  try {
    const asked: Promise<void>[] = [];
    for (const gateway of gateways) {
      const one = ask(gateway);
      asked.push(one);
      let timer: ReturnType<typeof setTimeout> | undefined;
      const slow = new Promise<void>((resolve) => (timer = setTimeout(resolve, ORDER_STATUS_NEXT_MS)));
      await Promise.race([one, whenKnown, slow]);
      clearTimeout(timer);
      if (known) return known;
    }
    await Promise.race([Promise.all(asked), whenKnown]);
    if (known) return known;
  } finally {
    for (const controller of controllers) controller.abort();
  }
  if (!answered) throw new VarnirError('NODE_UNREACHABLE', 'No gateway answered /order/status.');
  return {state: 'not-present'};
}

const NOT_A_MARKET_ORDER =
  'This is not a prediction-market order (no leg on network "market"): an exchange order is cancelled with client.cancelOrder(orderHash), not client.markets.cancelOrder.';

/** The tenant id an operator gateway's public `/v1/config` names, or null when it cannot be read. */
async function gatewayTenantId(gateway: string): Promise<string | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  try {
    const res = await fetch(`${gateway}/v1/config`, {signal: controller.signal});
    if (!res.ok) return null;
    const body: any = await res.json().catch(() => null);
    return body && typeof body.tenantId === 'string' && HEX64.test(body.tenantId) ? body.tenantId : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** An order by hash from the gateways' whole book (`/book/orders`, exchange and market orders together), or null. */
export async function findOrderInBook(gateways: readonly string[], orderHash: string, opts: {timeoutMs?: number} = {}): Promise<unknown | null> {
  const book = await gatewayGet<unknown>(gateways, '/book/orders', opts.timeoutMs ? {timeoutMs: opts.timeoutMs} : undefined).catch(() => null);
  if (!Array.isArray(book)) return null;
  const hit = book.find((e: any) => e && e.orderHash === orderHash && e.order && marketOrderHash(e.order) === orderHash);
  return hit ? (hit as {order: unknown}).order : null;
}
