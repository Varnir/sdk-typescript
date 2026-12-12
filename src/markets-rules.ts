/**
 * The PURE rules of Varnir.Markets that a client needs (the Varnir.Markets contract reference; plan
 * the markets SDK design): how a market order is built, hashed and checked, `finality()`, the trade gate
 * and the eligibility check. No network and no key here, so a reader (or a test) can use them without a client.
 *
 * The contract (Varnir.Markets) is the authority. These restate the matcher's copy
 * (the minigate's market-matcher.ts: parseMarketOrder, marketFinality, marketTradeBlock, marketPartyRefusal) WITH
 * ITS WORDS, so a refusal the client gives before signing is the same text the gateway would send back. The pinning:
 * test/markets-rules.test.ts runs the contract's own finality tables and markets-kit's order builder; the shared
 * vectors (vectors/markets.json) are checked by the minigate's own suite against
 * parseMarketOrder and its signature check.
 *
 * BigInt() calls, never `10n` literals: some consumers compile this package's source at an ES2017 target.
 */
import {sha256} from '@noble/hashes/sha256';
import {bytesToHex, utf8ToBytes} from '@noble/hashes/utils';
import {VarnirError} from './errors.js';

/** The pseudo-network of a position leg; its token is `<marketId>.yes` or `<marketId>.no` (contract MARKET_NET). */
export const MARKET_NET = 'market';
/** Prices are whole cents, 1 to 99 of 100 (contract TICK). */
export const MARKET_PRICE_TICK = 100;
/** Every share amount is a multiple of this many raw units (contract SHARE_STEP). */
export const MARKET_SHARE_STEP = BigInt(100);
/** An order may expire at most this long after its market closes (contract ORDER_EXPIRE_GRACE_MS). */
export const MARKET_ORDER_EXPIRE_GRACE_MS = 24 * 60 * 60 * 1000;
export const MARKET_OUTCOMES = ['YES', 'NO', 'INVALID'] as const;
export type MarketOutcome = (typeof MARKET_OUTCOMES)[number];
/** The markets modes in order, as Varnir.Tenants stores them (effective = min(mode, ceiling)). */
export const MARKETS_MODES = ['off', 'view', 'trade', 'create', 'resolve'] as const;

const HEX64 = /^[0-9a-f]{64}$/;
const JURISDICTION = /^[A-Z]{2}(-[A-Z0-9]{1,3})?$/;
const POSITION_TOKEN = /^([0-9a-f]{64})\.(yes|no)$/;
const ZERO = BigInt(0);

const sha256Hex = (v: string): string => bytesToHex(sha256(utf8ToBytes(v)));
const isOutcome = (v: unknown): v is MarketOutcome => typeof v === 'string' && (MARKET_OUTCOMES as readonly string[]).indexOf(v) >= 0;
const isSet = (v: unknown): boolean => v !== null && v !== undefined;

// ── ids ─────────────────────────────────────────────────────────────────────────

/** The directory stream of a tenant's markets: sha256(tenantId + "|varnir.markets.dir"). */
export function marketsDirectoryId(tenantId: string): string {
  return sha256Hex(`${tenantId}|varnir.markets.dir`);
}

/** The key of a user's eligibility record of one tenant in its `el` map. */
export function marketEligibilityKey(tenantId: string, userId: string): string {
  return sha256Hex(`${tenantId}|${userId}|varnir.markets.eligible`);
}

// ── finality ────────────────────────────────────────────────────────────────────

export type MarketFinalityState = 'open' | 'closed' | 'pending' | 'final';
/** How a market got where it is, for display only (the contract's informational `phase`); null while open or closed. */
export type MarketFinalityPhase = 'proposed' | 'disputed' | 'ruled' | 'undisputed' | 'timeout' | 'no-answer' | 'voted';
export interface MarketFinality {
  state: MarketFinalityState;
  outcome: MarketOutcome | null;
  phase: MarketFinalityPhase | null;
}

const PHASES: readonly string[] = ['proposed', 'disputed', 'ruled', 'undisputed', 'timeout', 'no-answer', 'voted'];

/**
 * Varnir.Markets `finality(market, now)`, row for row (the oracle plan's nine rows, in order): a latched settlement,
 * an optimistic ruling, an open dispute (pending until the arbiters' window ends, then INVALID by rule), a proposal
 * (pending inside its dispute window), open before close, INVALID by rule from resolveBy, else closed.
 */
export function marketFinality(market: {closeAt: number; resolveBy: number; settled?: unknown; resolution?: unknown}, now: number): MarketFinality {
  const r = (market.resolution && typeof market.resolution === 'object' ? market.resolution : {}) as {
    kind?: unknown;
    proposal?: {outcome?: unknown; at?: unknown} | null;
    disputeWindowMs?: unknown;
    dispute?: {at?: unknown} | null;
    ruling?: {outcome?: unknown} | null;
    escalation?: {windowMs?: unknown} | null;
  };
  const s = market.settled as {outcome?: unknown; phase?: unknown} | null | undefined;
  if (s && typeof s === 'object' && isOutcome(s.outcome)) {
    const latched = typeof s.phase === 'string' && PHASES.indexOf(s.phase) >= 0 ? (s.phase as MarketFinalityPhase) : r.proposal ? 'voted' : 'no-answer';
    return {state: 'final', outcome: s.outcome, phase: latched};
  }
  const optimistic = r.kind === 'optimistic';
  if (optimistic && r.ruling && typeof r.ruling === 'object' && isOutcome(r.ruling.outcome)) return {state: 'final', outcome: r.ruling.outcome, phase: 'ruled'};
  if (optimistic && r.dispute && typeof r.dispute === 'object') {
    // The escalation seam: a malformed window or dispute time reads as timed out (INVALID by rule, never stuck).
    const esc = r.escalation && typeof r.escalation === 'object' ? r.escalation : {};
    const windowMs = Number.isSafeInteger(esc.windowMs) ? (esc.windowMs as number) : 0;
    const at = Number.isSafeInteger(r.dispute.at) ? (r.dispute.at as number) : 0;
    return now >= at + windowMs ? {state: 'final', outcome: 'INVALID', phase: 'timeout'} : {state: 'pending', outcome: null, phase: 'disputed'};
  }
  const p = r.proposal;
  if (p && typeof p === 'object' && isOutcome(p.outcome)) {
    const windowMs = Number.isSafeInteger(r.disputeWindowMs) ? (r.disputeWindowMs as number) : 0;
    if (now >= (p.at as number) + windowMs) return {state: 'final', outcome: p.outcome, phase: optimistic ? 'undisputed' : 'voted'};
    return {state: 'pending', outcome: p.outcome, phase: 'proposed'};
  }
  if (now < market.closeAt) return {state: 'open', outcome: null, phase: null};
  if (now >= market.resolveBy) return {state: 'final', outcome: 'INVALID', phase: 'no-answer'};
  return {state: 'closed', outcome: null, phase: null};
}

// ── a market's terms ────────────────────────────────────────────────────────────

/** What an order must respect, from a market stream (immutable after createMarket, except pause and resolution). */
export interface MarketTerms {
  marketId: string;
  tenantId: string;
  collateral: {network: string; token: string; decimals: number};
  closeAt: number;
  resolveBy: number;
  minOrder: bigint;
  maxOrder: bigint;
  /** caps.maxPerUser, when it reads as a whole number. */
  maxPerUser: bigint | null;
  /** The resolver set (a set market) or the arbiters (an optimistic one): neither may trade. */
  resolvers: string[];
  /** An optimistic market's reporter (may not trade); null for a set market. */
  reporter: string | null;
  /** Who listed it (the tenant or its market desk; a desk may not trade in what it listed); null when absent. */
  createdBy: string | null;
}

/** The market's terms from its stream state, or null when `state` is not the market `marketId` (the matcher's marketTermsFrom). */
export function marketTermsFrom(marketId: string, state: unknown): MarketTerms | null {
  const s = state as Record<string, any> | null;
  if (!s || typeof s !== 'object' || s.kind !== 'varnir.market' || s.marketId !== marketId || typeof s.tenantId !== 'string') return null;
  const c = s.collateral;
  // 0-36: Varnir.TokenRegistry's MAX_DECIMALS (the collateral list itself is 6 and 18). Anything else is not a stream the
  // contract wrote, and it would reach `BigInt(10) ** BigInt(decimals)` below: -1 throws, 1e9 spins ~18 s of CPU.
  if (!c || typeof c.network !== 'string' || typeof c.token !== 'string' || !Number.isInteger(c.decimals) || c.decimals < 0 || c.decimals > 36) return null;
  if (!s.caps || !s.resolution || !Array.isArray(s.resolution.resolvers)) return null;
  if (!Number.isSafeInteger(s.closeAt) || !Number.isSafeInteger(s.resolveBy)) return null;
  const whole = (v: unknown): bigint | null => (typeof v === 'string' && /^[0-9]{1,40}$/.test(v) ? BigInt(v) : typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? BigInt(v) : null);
  const maxOrder = whole(s.caps.maxOrder);
  if (maxOrder === null) return null;
  // The contract's minOrderOf: caps.minOrder, else one whole token of the collateral.
  const m = s.caps.minOrder;
  const minOrder = typeof m === 'string' && /^[1-9][0-9]{0,39}$/.test(m) ? BigInt(m) : BigInt(10) ** BigInt(c.decimals);
  return {
    marketId,
    tenantId: s.tenantId,
    collateral: {network: c.network, token: c.token, decimals: c.decimals},
    closeAt: s.closeAt,
    resolveBy: s.resolveBy,
    minOrder,
    maxOrder,
    maxPerUser: whole(s.caps.maxPerUser),
    resolvers: s.resolution.resolvers.filter((r: unknown): r is string => typeof r === 'string'),
    reporter: typeof s.resolution.reporter === 'string' ? s.resolution.reporter : null,
    createdBy: typeof s.createdBy === 'string' && HEX64.test(s.createdBy) ? s.createdBy : null,
  };
}

// ── orders ──────────────────────────────────────────────────────────────────────

export interface MarketOrderLeg {
  network: string;
  token: string;
  amount: string;
}

/**
 * A prediction-market order exactly as Varnir.Markets reads and hashes it. The FIELD ORDER is part of the signed
 * bytes and the hash (`sha256(JSON.stringify(order))`): build it only with buildMarketOrder.
 */
export interface MarketOrder {
  maker: string;
  give: MarketOrderLeg;
  want: MarketOrderLeg;
  expire: number;
  salt: string;
  domain: {namespace: string; contract: string};
  fee: {tenant: string; maxBps: number};
}

export interface BuildMarketOrderInput {
  maker: string;
  side: 'buy' | 'sell';
  outcome: 'yes' | 'no';
  /** Raw units of the collateral (one share pays one raw unit on a win); a multiple of MARKET_SHARE_STEP. */
  shares: bigint;
  /** Whole cents, 1 to 99. */
  priceCents: number;
  expire: number;
  salt: string;
  /** The most this order pays as a taker, in basis points (0 to 10000). */
  maxBps: number;
  namespace: string;
  /** The bare Varnir.Markets contract id (the order's domain). */
  contract: string;
}

const refusal = (message: string): VarnirError => new VarnirError('VALIDATION', `Markets - ${message}`);

/**
 * Builds a market order against its market's terms, refusing (VarnirError 'VALIDATION', in the matcher's words)
 * anything the matcher's intake or the contract would refuse on the order itself: price off 1-99, a size that is not a
 * positive multiple of 100 raw units, below minOrder or above maxOrder, an expire not in the future or more than a day
 * after close, a fee cap outside 0-10000. Pure: the caller signs it.
 */
export function buildMarketOrder(input: BuildMarketOrderInput, terms: MarketTerms, now: number): MarketOrder {
  if (!HEX64.test(input.maker)) throw refusal('order makers must be bare 64-hex identity ids');
  if (!HEX64.test(input.contract)) throw new VarnirError('VALIDATION', 'The Varnir.Markets contract id must be 64 lowercase hex characters.');
  if (input.side !== 'buy' && input.side !== 'sell') throw new VarnirError('VALIDATION', "side must be 'buy' or 'sell'.");
  if (input.outcome !== 'yes' && input.outcome !== 'no') throw new VarnirError('VALIDATION', "outcome must be 'yes' or 'no'.");
  if (!Number.isInteger(input.priceCents) || input.priceCents < 1 || input.priceCents > MARKET_PRICE_TICK - 1) throw refusal('Order price must be from 1 to 99 cents');
  if (!(input.shares > ZERO)) throw refusal('Order amounts must be greater than 0');
  if (input.shares % MARKET_SHARE_STEP !== ZERO) throw refusal(`Order size must be a multiple of ${MARKET_SHARE_STEP} raw units`);
  if (!Number.isSafeInteger(input.expire)) throw refusal('Order expire must be whole milliseconds');
  if (!(input.expire > now)) throw refusal('Order has expired');
  if (typeof input.salt !== 'string' || input.salt === '') throw new VarnirError('VALIDATION', 'salt must be a non-empty string.');
  // Whole cents times a multiple of 100 raw units: the collateral leg is exact, never dust.
  const usdt = (input.shares * BigInt(input.priceCents)) / BigInt(MARKET_PRICE_TICK);
  const collateral: MarketOrderLeg = {network: terms.collateral.network, token: terms.collateral.token, amount: usdt.toString()};
  const position: MarketOrderLeg = {network: MARKET_NET, token: `${terms.marketId}.${input.outcome}`, amount: input.shares.toString()};
  const order: MarketOrder = {
    maker: input.maker,
    give: input.side === 'buy' ? collateral : position,
    want: input.side === 'buy' ? position : collateral,
    expire: input.expire,
    salt: input.salt,
    domain: {namespace: input.namespace, contract: input.contract},
    fee: {tenant: terms.tenantId, maxBps: input.maxBps},
  };
  const problem = checkMarketOrder(order, terms);
  if (problem) throw new VarnirError('VALIDATION', problem);
  return order;
}

/** The order hash exactly as Varnir.Markets (and Swap) compute it: hex sha256 of JSON.stringify(order). */
export function marketOrderHash(order: MarketOrder): string {
  return sha256Hex(JSON.stringify(order));
}

function readLeg(leg: any, label: string): {network: string; token: string; amount: bigint} | string {
  if (!leg || typeof leg !== 'object') return `Markets - ${label} is missing`;
  if (typeof leg.network !== 'string' || !leg.network || typeof leg.token !== 'string' || !leg.token) return `Markets - ${label} must name network and token`;
  const raw = String(leg.amount);
  if (!/^[0-9]{1,40}$/.test(raw)) return `Markets - ${label} amount must be a decimal integer in smallest units`;
  return {network: leg.network, token: leg.token, amount: BigInt(raw)};
}

/**
 * Why the matcher's parseMarketOrder (the contract's readOrder) refuses `order` against `terms`, in its own words, or
 * null when it would read it. Checks the legs, the grid, minOrder/maxOrder, expire against the close and the fee; not
 * the clock, the signature or the maker (the client and the ledger check those).
 */
export function checkMarketOrder(order: unknown, terms: MarketTerms, label = 'Order'): string | null {
  const o = order as any;
  if (!o || typeof o !== 'object') return `Markets - ${label} is missing`;
  const give = readLeg(o.give, `${label} give`);
  if (typeof give === 'string') return give;
  const want = readLeg(o.want, `${label} want`);
  if (typeof want === 'string') return want;
  const notThis = `Markets - ${label} is not an order for this market (a position leg of this market against its collateral)`;
  const pos = (l: {network: string; token: string}) => (l.network === MARKET_NET ? POSITION_TOKEN.exec(l.token) : null);
  const pg = pos(give);
  const pw = pos(want);
  let legs: {marketId: string; shares: bigint; usdt: bigint; collateral: {network: string; token: string}};
  if (pw && give.network !== MARKET_NET) legs = {marketId: pw[1]!, shares: want.amount, usdt: give.amount, collateral: give};
  else if (pg && want.network !== MARKET_NET) legs = {marketId: pg[1]!, shares: give.amount, usdt: want.amount, collateral: want};
  else return notThis;
  if (legs.marketId !== terms.marketId || legs.collateral.network !== terms.collateral.network || legs.collateral.token !== terms.collateral.token) return notThis;
  const {shares, usdt} = legs;
  if (!(shares > ZERO) || !(usdt > ZERO)) return `Markets - ${label} amounts must be greater than 0`;
  if (shares % MARKET_SHARE_STEP !== ZERO) return `Markets - ${label} size must be a multiple of ${MARKET_SHARE_STEP} raw units`;
  const cents = usdt * BigInt(MARKET_PRICE_TICK);
  if (cents % shares !== ZERO) return `Markets - ${label} price is off the grid: it must be a whole cent`;
  const price = cents / shares;
  if (!(price >= BigInt(1) && price <= BigInt(MARKET_PRICE_TICK - 1))) return `Markets - ${label} price must be from 1 to 99 cents`;
  if (shares < terms.minOrder) return `Markets - ${label} size is below this market's minOrder (${terms.minOrder})`;
  if (shares > terms.maxOrder) return `Markets - ${label} is above this market's maxOrder (${terms.maxOrder})`;
  if (!Number.isSafeInteger(Number(o.expire))) return `Markets - ${label} expire must be whole milliseconds`;
  if (Number(o.expire) > terms.closeAt + MARKET_ORDER_EXPIRE_GRACE_MS) return `Markets - ${label} expires more than a day after the market closes`;
  const fee = o.fee;
  if (!fee || typeof fee !== 'object' || fee.tenant !== terms.tenantId) return `Markets - ${label} must carry fee {tenant, maxBps} naming this market's tenant`;
  if (!Number.isInteger(fee.maxBps) || fee.maxBps < 0 || fee.maxBps > 10000) return `Markets - ${label} fee.maxBps must be a whole number from 0 to 10000`;
  return null;
}

/** An order's side, outcome, size and price read back (no terms), or null for anything that is not a market order. */
export function readMarketOrder(order: unknown): {marketId: string; side: 'buy' | 'sell'; outcome: 'yes' | 'no'; shares: string; priceCents: number} | null {
  const o = order as any;
  const g = o?.give;
  const w = o?.want;
  if (!g || !w) return null;
  const pg = g.network === MARKET_NET ? POSITION_TOKEN.exec(String(g.token)) : null;
  const pw = w.network === MARKET_NET ? POSITION_TOKEN.exec(String(w.token)) : null;
  const m = pw && g.network !== MARKET_NET ? {pos: pw, side: 'buy' as const, shares: w.amount, usdt: g.amount} : pg && w.network !== MARKET_NET ? {pos: pg, side: 'sell' as const, shares: g.amount, usdt: w.amount} : null;
  if (!m || !/^[0-9]{1,40}$/.test(String(m.shares)) || !/^[0-9]{1,40}$/.test(String(m.usdt))) return null;
  const shares = BigInt(String(m.shares));
  if (!(shares > ZERO)) return null;
  return {marketId: m.pos[1]!, side: m.side, outcome: m.pos[2] as 'yes' | 'no', shares: shares.toString(), priceCents: Number((BigInt(String(m.usdt)) * BigInt(MARKET_PRICE_TICK)) / shares)};
}

// ── the gate, restated ──────────────────────────────────────────────────────────

function modeRank(mode: unknown): number {
  const i = (MARKETS_MODES as readonly string[]).indexOf(mode as string);
  return i < 0 ? 0 : i;
}

/**
 * The tenant's `market.fill` rate in basis points from its master, as the matcher's marketFillRateOf reads it: 0 when
 * the master names no rate, null when it is not a tenant master or the rate is malformed (not a whole number of basis
 * points from 0 to 10000). Null means unknown: never sign a fee cap from it.
 */
export function marketFillFeeBps(master: unknown): number | null {
  const m = master as any;
  if (!m || typeof m !== 'object' || m.kind !== 'varnir.tenant') return null;
  const rate = m.feeConfig?.rates?.['market.fill'];
  if (!rate) return 0;
  return Number.isInteger(rate.bps) && rate.bps >= 0 && rate.bps <= 10000 ? rate.bps : null;
}

/**
 * Gate steps 1, 2 and the pauses of step 6 at `trade` (contract gateTenant + gateOpen), in the matcher's words: why a
 * trade in this market is refused for EVERYONE now, or null. Never an order's fault.
 */
export function marketTradeBlock(market: any, master: any, now: number): string | null {
  const mk = master && master.markets && typeof master.markets === 'object' && !Array.isArray(master.markets) ? master.markets : {};
  const need = modeRank('trade');
  const ceiling = modeRank(mk.ceiling);
  if (ceiling < need) return `Markets - Varnir has not enabled trade for this tenant (ceiling ${MARKETS_MODES[ceiling]})`;
  if (!master || master.kind !== 'varnir.tenant' || master.tenantId !== market.tenantId) return "Markets - the tenant stream is not this market's tenant master";
  if (master.suspended !== false) return 'Markets - this tenant is suspended';
  if (isSet(master.parentId)) return 'Markets - sub-tenants cannot run markets in v1';
  const mode = modeRank(mk.mode);
  const eff = mode < ceiling ? mode : ceiling;
  if (eff < need) return `Markets - this tenant's markets mode is ${MARKETS_MODES[eff]}: trade is needed`;
  if (isSet(mk.pausedAt)) return "Markets - this tenant's markets are paused";
  if (isSet(market.pausedAt)) return 'Markets - this market is paused';
  if (marketFinality(market, now).state !== 'open') return 'Markets - this market is closed for trading';
  return null;
}

/**
 * Gate steps 3 and 4 for one party (contract gateParty), in the matcher's words: its eligibility record of THIS
 * market's tenant exists, has a jurisdiction neither denied nor outside an allow list, is unexpired, of the current
 * epoch and tier `trade`. The reason it is refused, or null. `market` may be null for a tenant-wide check (no
 * market-level allow list).
 */
export function marketPartyRefusal(market: {tenantId: string; allowJ?: unknown} | null, master: any, tenantId: string, userId: string, userState: any, now: number, label: string): string | null {
  const mk = master && master.markets && typeof master.markets === 'object' ? master.markets : {};
  const h = marketEligibilityKey(tenantId, userId);
  const map = userState && userState.el && typeof userState.el === 'object' && !Array.isArray(userState.el) ? userState.el : null;
  const el = map && map[h] && typeof map[h] === 'object' ? map[h] : null;
  if (!el) return `Markets - ${label} holds no eligibility record of this tenant`;
  if (typeof el.j !== 'string' || !JURISDICTION.test(el.j)) return `Markets - ${label}'s eligibility record has no jurisdiction`;
  const covers = (list: any, j: string) => Array.isArray(list) && list.some((x: any) => typeof x === 'string' && (j === x || j.indexOf(x + '-') === 0));
  if (covers(mk.floorDeny, el.j) || covers(mk.denyJ, el.j)) return `Markets - ${label} is in a jurisdiction this tenant may not serve`;
  if (Array.isArray(mk.allowJ) && mk.allowJ.length > 0 && !covers(mk.allowJ, el.j)) return `Markets - ${label} is outside the tenant's allowed jurisdictions`;
  if (market && Array.isArray(market.allowJ) && market.allowJ.length > 0 && !covers(market.allowJ, el.j)) return `Markets - ${label} is outside this market's allowed jurisdictions`;
  if (!Number.isSafeInteger(el.expires) || !(now < el.expires)) return `Markets - ${label}'s eligibility has expired`;
  const epoch = Number.isSafeInteger(mk.eligibilityEpoch) ? mk.eligibilityEpoch : 0;
  if (el.epoch !== epoch) return `Markets - ${label}'s eligibility was revoked`;
  if (el.tier !== 'trade') return `Markets - ${label}'s eligibility does not allow trading`;
  return null;
}
