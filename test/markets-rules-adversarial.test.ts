/**
 * The SDK's market rules (src/markets-rules.ts) attacked one rule at a time.
 *
 * The mutation pilot (the test-coverage plan §4.1) left 137 of 504 mutants of this file alive against
 * test/markets.test.ts, among them `checkMarketOrder` accepting an order for another market or naming another tenant,
 * every input refusal of `buildMarketOrder`, the malformed-stream guards of `marketTermsFrom`, the whole eligibility
 * check of `marketPartyRefusal` and the master and sub-tenant blocks of `marketTradeBlock`. Each test below pins one of
 * those behaviours with the matcher's words, starting from the shared markets vector fixture
 * (vectors/markets.json) and bending one field.
 *
 * Mutants left alive on purpose (equivalent, so no test can kill them) are listed in the PR, not here.
 */
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {VarnirError} from '../src/errors';
import {
  MARKET_ORDER_EXPIRE_GRACE_MS,
  buildMarketOrder,
  checkMarketOrder,
  marketEligibilityKey,
  marketFillFeeBps,
  marketFinality,
  marketPartyRefusal,
  marketTermsFrom,
  marketTradeBlock,
  readMarketOrder,
  type BuildMarketOrderInput,
  type MarketOrder,
} from '../src/markets-rules';

const here = dirname(fileURLToPath(import.meta.url));
const V = JSON.parse(readFileSync(join(here, '../vectors/markets.json'), 'utf8'));
const F = V.fixture;
const MARKET: string = F.market.marketId;
const TENANT: string = F.master.tenantId;
const NOW: number = F.now;
const CLOSE: number = F.market.closeAt;
const OTHER = 'abababababababababababababababababababababababababababababababab';
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v));

const terms = () => marketTermsFrom(MARKET, clone(F.market))!;
const input = (over: Partial<BuildMarketOrderInput> = {}): BuildMarketOrderInput => ({
  maker: F.maker,
  side: 'buy',
  outcome: 'yes',
  shares: BigInt(10_000_000),
  priceCents: 40,
  expire: CLOSE,
  salt: '01',
  maxBps: 100,
  namespace: 'varnir',
  contract: F.marketsContractId,
  ...over,
});
/** A good buy of 10 YES shares (10,000,000 raw) at 40 cents: give 4,000,000 collateral, want the position. */
const good = (over: Partial<BuildMarketOrderInput> = {}): MarketOrder => buildMarketOrder(input(over), terms(), NOW);
const refusedWith = (fn: () => unknown, message: string) =>
  assert.throws(fn, (e: unknown) => e instanceof VarnirError && e.code === 'VALIDATION' && e.message === message, message);

const NOT_THIS = 'Markets - Order is not an order for this market (a position leg of this market against its collateral)';
const FEE_TENANT = "Markets - Order must carry fee {tenant, maxBps} naming this market's tenant";
const FEE_BPS = 'Markets - Order fee.maxBps must be a whole number from 0 to 10000';

// ── checkMarketOrder: this market, this collateral ─────────────────────────────

test('checkMarketOrder accepts the good buy order', () => {
  assert.equal(checkMarketOrder(good(), terms()), null);
});

test('checkMarketOrder accepts the good sell order', () => {
  assert.equal(checkMarketOrder(good({side: 'sell'}), terms()), null);
});

test('checkMarketOrder refuses a buy of another market\'s position against this collateral', () => {
  const o = good();
  o.want.token = `${OTHER}.yes`;
  assert.equal(checkMarketOrder(o, terms()), NOT_THIS);
});

test('checkMarketOrder refuses a sell of another market\'s position for this collateral', () => {
  const o = good({side: 'sell'});
  o.give.token = `${OTHER}.no`;
  assert.equal(checkMarketOrder(o, terms()), NOT_THIS);
});

test('checkMarketOrder refuses this market\'s position against the right token on another network', () => {
  const o = good();
  o.give.network = 'SEP';
  assert.equal(checkMarketOrder(o, terms()), NOT_THIS);
});

test('checkMarketOrder refuses this market\'s position against another token on the right network', () => {
  const o = good();
  o.give.token = 'a614f803b6fd780986a42c78ec9c7f77e6ded13c';
  assert.equal(checkMarketOrder(o, terms()), NOT_THIS);
});

test('checkMarketOrder refuses an order whose two legs are both positions', () => {
  const o = good();
  o.give = {network: 'market', token: `${MARKET}.no`, amount: o.give.amount};
  assert.equal(checkMarketOrder(o, terms()), NOT_THIS);
});

test('checkMarketOrder refuses a position token that is not <64 hex>.yes or .no', () => {
  for (const token of [`${MARKET}.maybe`, `${MARKET}.YES`, `${MARKET.slice(1)}.yes`, `${MARKET}.yes `, MARKET]) {
    const o = good();
    o.want.token = token;
    assert.equal(checkMarketOrder(o, terms()), NOT_THIS, token);
  }
});

// ── checkMarketOrder: the fee names this market's tenant ───────────────────────

test('checkMarketOrder refuses an order whose fee names another tenant', () => {
  const o = good();
  o.fee.tenant = OTHER;
  assert.equal(checkMarketOrder(o, terms()), FEE_TENANT);
});

test('checkMarketOrder refuses an order with no fee', () => {
  const o: any = good();
  delete o.fee;
  assert.equal(checkMarketOrder(o, terms()), FEE_TENANT);
});

test('checkMarketOrder refuses a fee that is not an object, even one spelling the tenant id', () => {
  const o: any = good();
  o.fee = TENANT;
  assert.equal(checkMarketOrder(o, terms()), FEE_TENANT);
});

test('checkMarketOrder refuses a fee with the tenant id in another case', () => {
  // The fixture tenant is all digits, so take terms whose tenant has letters.
  const t = {...terms(), tenantId: 'ab'.repeat(32)};
  const o = good();
  o.fee.tenant = 'AB'.repeat(32);
  assert.equal(checkMarketOrder(o, t), FEE_TENANT);
});

test('checkMarketOrder accepts maxBps 0 and 10000, the ends of the range', () => {
  for (const maxBps of [0, 10000]) assert.equal(checkMarketOrder(good({maxBps}), terms()), null, String(maxBps));
});

test('checkMarketOrder refuses maxBps -1, 10001, 1.5, "100" and NaN', () => {
  for (const maxBps of [-1, 10001, 1.5, '100', Number.NaN]) {
    const o: any = good();
    o.fee.maxBps = maxBps;
    assert.equal(checkMarketOrder(o, terms()), FEE_BPS, String(maxBps));
  }
});

// ── checkMarketOrder: sizes and prices ─────────────────────────────────────────

/** A buy of `shares` raw shares paying `usdt` raw collateral. */
const buy = (shares: bigint | string, usdt: bigint | string) => {
  const o = good();
  o.want.amount = String(shares);
  o.give.amount = String(usdt);
  return o;
};

test('checkMarketOrder refuses 0 shares with the amounts message, never a division by zero', () => {
  assert.equal(checkMarketOrder(buy('0', '4000000'), terms()), 'Markets - Order amounts must be greater than 0');
});

test('checkMarketOrder refuses 0 collateral for a positive size', () => {
  assert.equal(checkMarketOrder(buy('10000000', '0'), terms()), 'Markets - Order amounts must be greater than 0');
});

test('checkMarketOrder refuses a size off the 100-unit grid', () => {
  assert.equal(checkMarketOrder(buy('10000050', '4000020'), terms()), 'Markets - Order size must be a multiple of 100 raw units');
});

test('checkMarketOrder refuses a price that is not a whole cent', () => {
  assert.equal(checkMarketOrder(buy('10000000', '4000001'), terms()), 'Markets - Order price is off the grid: it must be a whole cent');
});

test('checkMarketOrder accepts 1 and 99 cents, the ends of the price range', () => {
  assert.equal(checkMarketOrder(buy('10000000', '100000'), terms()), null);
  assert.equal(checkMarketOrder(buy('10000000', '9900000'), terms()), null);
});

test('checkMarketOrder refuses 100 cents (the collateral equals the size)', () => {
  assert.equal(checkMarketOrder(buy('10000000', '10000000'), terms()), 'Markets - Order price must be from 1 to 99 cents');
});

test('checkMarketOrder refuses a price above 100 cents', () => {
  assert.equal(checkMarketOrder(buy('10000000', '20000000'), terms()), 'Markets - Order price must be from 1 to 99 cents');
});

test('checkMarketOrder accepts a size exactly at minOrder', () => {
  assert.equal(checkMarketOrder(buy('1000000', '400000'), terms()), null);
});

test('checkMarketOrder refuses a size one step below minOrder', () => {
  assert.equal(checkMarketOrder(buy('999900', '399960'), terms()), "Markets - Order size is below this market's minOrder (1000000)");
});

test('checkMarketOrder accepts a size exactly at maxOrder', () => {
  assert.equal(checkMarketOrder(buy('500000000', '200000000'), terms()), null);
});

test('checkMarketOrder refuses a size one step above maxOrder', () => {
  assert.equal(checkMarketOrder(buy('500000100', '200000040'), terms()), "Markets - Order is above this market's maxOrder (500000000)");
});

test('checkMarketOrder reads an amount given as a number like the same decimal string', () => {
  const o: any = buy('10000000', '4000000');
  o.want.amount = 10000000;
  assert.equal(checkMarketOrder(o, terms()), null);
});

test('checkMarketOrder refuses a negative, exponent, decimal or 41-digit amount', () => {
  for (const amount of ['-10000000', '1e7', '10000000.0', '1'.repeat(41), '', ' 10000000']) {
    const o = good();
    o.want.amount = amount;
    assert.equal(checkMarketOrder(o, terms()), 'Markets - Order want amount must be a decimal integer in smallest units', JSON.stringify(amount));
  }
});

// ── checkMarketOrder: legs, expire, label ──────────────────────────────────────

test('checkMarketOrder refuses a missing order, and a non-object', () => {
  assert.equal(checkMarketOrder(null, terms()), 'Markets - Order is missing');
  assert.equal(checkMarketOrder('order', terms()), 'Markets - Order is missing');
});

test('checkMarketOrder names the leg that is missing', () => {
  const o: any = good();
  delete o.want;
  assert.equal(checkMarketOrder(o, terms()), 'Markets - Order want is missing');
});

test('checkMarketOrder refuses a leg with an empty network or token', () => {
  const a: any = good();
  a.give.network = '';
  assert.equal(checkMarketOrder(a, terms()), 'Markets - Order give must name network and token');
  const b: any = good();
  b.give.token = '';
  assert.equal(checkMarketOrder(b, terms()), 'Markets - Order give must name network and token');
});

test('checkMarketOrder uses the caller\'s label in its words', () => {
  assert.equal(checkMarketOrder(null, terms(), 'Taker order'), 'Markets - Taker order is missing');
});

test('checkMarketOrder accepts an expire exactly one day after the close', () => {
  const o = good();
  o.expire = CLOSE + MARKET_ORDER_EXPIRE_GRACE_MS;
  assert.equal(checkMarketOrder(o, terms()), null);
});

test('checkMarketOrder refuses an expire one millisecond past the day after the close', () => {
  const o = good();
  o.expire = CLOSE + MARKET_ORDER_EXPIRE_GRACE_MS + 1;
  assert.equal(checkMarketOrder(o, terms()), 'Markets - Order expires more than a day after the market closes');
});

test('checkMarketOrder refuses a fractional or non-numeric expire', () => {
  for (const expire of [CLOSE + 0.5, 'soon', Number.MAX_SAFE_INTEGER + 2]) {
    const o: any = good();
    o.expire = expire;
    assert.equal(checkMarketOrder(o, terms()), 'Markets - Order expire must be whole milliseconds', String(expire));
  }
});

// ── buildMarketOrder: refusals before anything is built ────────────────────────

test('buildMarketOrder refuses a maker that is not 64 lower-case hex', () => {
  for (const maker of [F.maker.toUpperCase(), `0x${F.maker}`, F.maker.slice(1), '']) {
    refusedWith(() => good({maker}), 'Markets - order makers must be bare 64-hex identity ids');
  }
});

test('buildMarketOrder refuses a contract id that is not 64 lower-case hex', () => {
  refusedWith(() => good({contract: `${F.marketsContractId}.markets`}), 'The Varnir.Markets contract id must be 64 lowercase hex characters.');
});

test('buildMarketOrder refuses a side other than buy or sell', () => {
  refusedWith(() => good({side: 'hold' as 'buy'}), "side must be 'buy' or 'sell'.");
});

test('buildMarketOrder refuses an outcome other than yes or no', () => {
  refusedWith(() => good({outcome: 'invalid' as 'yes'}), "outcome must be 'yes' or 'no'.");
});

test('buildMarketOrder refuses a price of 0, 100 and a fraction of a cent', () => {
  for (const priceCents of [0, 100, 40.5]) refusedWith(() => good({priceCents}), 'Markets - Order price must be from 1 to 99 cents');
});

test('buildMarketOrder builds at 1 and 99 cents', () => {
  assert.equal(good({priceCents: 1}).give.amount, '100000');
  assert.equal(good({priceCents: 99}).give.amount, '9900000');
});

test('buildMarketOrder refuses a negative size before building a leg', () => {
  refusedWith(() => good({shares: BigInt(-10_000_000)}), 'Markets - Order amounts must be greater than 0');
});

test('buildMarketOrder refuses 0 shares', () => {
  refusedWith(() => good({shares: BigInt(0)}), 'Markets - Order amounts must be greater than 0');
});

test('buildMarketOrder refuses a size off the 100-unit grid', () => {
  refusedWith(() => good({shares: BigInt(10_000_050)}), 'Markets - Order size must be a multiple of 100 raw units');
});

test('buildMarketOrder refuses an expire given as a string, even of a valid time', () => {
  refusedWith(() => good({expire: String(CLOSE) as unknown as number}), 'Markets - Order expire must be whole milliseconds');
});

test('buildMarketOrder refuses an expire equal to now (not in the future)', () => {
  refusedWith(() => good({expire: NOW}), 'Markets - Order has expired');
});

test('buildMarketOrder builds with an expire one millisecond after now', () => {
  assert.equal(good({expire: NOW + 1}).expire, NOW + 1);
});

test('buildMarketOrder refuses an empty salt and a non-string salt', () => {
  refusedWith(() => good({salt: ''}), 'salt must be a non-empty string.');
  refusedWith(() => good({salt: 1 as unknown as string}), 'salt must be a non-empty string.');
});

test('buildMarketOrder passes on checkMarketOrder\'s refusal of a fee cap above 10000', () => {
  refusedWith(() => good({maxBps: 10001}), FEE_BPS);
});

test('buildMarketOrder puts the fee on the market\'s tenant and the domain on the given contract', () => {
  const o = good();
  assert.deepEqual(o.fee, {tenant: TENANT, maxBps: 100});
  assert.deepEqual(o.domain, {namespace: 'varnir', contract: F.marketsContractId});
});

test('buildMarketOrder: a sell gives the position and wants the collateral', () => {
  const o = good({side: 'sell', outcome: 'no', priceCents: 65});
  assert.deepEqual(o.give, {network: 'market', token: `${MARKET}.no`, amount: '10000000'});
  assert.deepEqual(o.want, {network: F.market.collateral.network, token: F.market.collateral.token, amount: '6500000'});
});

// ── readMarketOrder ────────────────────────────────────────────────────────────

test('readMarketOrder reads a buy back: side, outcome, size, price', () => {
  assert.deepEqual(readMarketOrder(good({priceCents: 37})), {marketId: MARKET, side: 'buy', outcome: 'yes', shares: '10000000', priceCents: 37});
});

test('readMarketOrder reads a sell back: side, outcome, size, price', () => {
  assert.deepEqual(readMarketOrder(good({side: 'sell', outcome: 'no', priceCents: 81})), {marketId: MARKET, side: 'sell', outcome: 'no', shares: '10000000', priceCents: 81});
});

test('readMarketOrder gives null for an order with 0 shares', () => {
  const o = good();
  o.want.amount = '0';
  assert.equal(readMarketOrder(o), null);
});

test('readMarketOrder gives null for a non-numeric size or collateral', () => {
  const a = good();
  a.want.amount = '1e7';
  assert.equal(readMarketOrder(a), null);
  const b = good();
  b.give.amount = '-4000000';
  assert.equal(readMarketOrder(b), null);
});

test('readMarketOrder gives null for an exchange order, two positions, or no legs', () => {
  assert.equal(readMarketOrder({give: {network: 'SEP', token: 'native', amount: '1'}, want: {network: 'TRX-NILE', token: 'native', amount: '1'}}), null);
  const both = good();
  both.give = {network: 'market', token: `${MARKET}.no`, amount: '100'};
  assert.equal(readMarketOrder(both), null);
  assert.equal(readMarketOrder({give: good().give}), null);
  assert.equal(readMarketOrder(null), null);
});

// ── marketTermsFrom ────────────────────────────────────────────────────────────

/** The fixture market with `bend` applied to a copy. */
const termsOf = (bend: (m: any) => void, id = MARKET) => {
  const m = clone(F.market);
  bend(m);
  return marketTermsFrom(id, m);
};

test('marketTermsFrom reads the fixture market', () => {
  assert.deepEqual(terms(), {
    marketId: MARKET,
    tenantId: TENANT,
    collateral: {network: 'TRX-NILE', token: F.market.collateral.token, decimals: 6},
    closeAt: CLOSE,
    resolveBy: F.market.resolveBy,
    minOrder: BigInt(1_000_000),
    maxOrder: BigInt(500_000_000),
    maxPerUser: BigInt(1_000_000_000),
    resolvers: ['9'.repeat(64)],
    reporter: null,
    createdBy: null,
  });
});

test('marketTermsFrom gives null for null, a string and an array', () => {
  assert.equal(marketTermsFrom(MARKET, null), null);
  assert.equal(marketTermsFrom(MARKET, 'market'), null);
  assert.equal(marketTermsFrom(MARKET, []), null);
});

test('marketTermsFrom gives null for a stream of another kind', () => {
  assert.equal(termsOf((m) => (m.kind = 'varnir.tenant')), null);
});

test('marketTermsFrom gives null when the stream is another market', () => {
  assert.equal(termsOf(() => {}, OTHER), null);
});

test('marketTermsFrom gives null when the tenant id is not a string', () => {
  assert.equal(termsOf((m) => (m.tenantId = 7)), null);
});

test('marketTermsFrom gives null for missing collateral', () => {
  assert.equal(termsOf((m) => delete m.collateral), null);
});

test('marketTermsFrom gives null for a collateral network or token that is not a string', () => {
  assert.equal(termsOf((m) => (m.collateral.network = 1)), null);
  assert.equal(termsOf((m) => (m.collateral.token = null)), null);
});

test('marketTermsFrom gives null for fractional or string decimals', () => {
  assert.equal(termsOf((m) => (m.collateral.decimals = 6.5)), null);
  assert.equal(termsOf((m) => (m.collateral.decimals = '6')), null);
});

test('marketTermsFrom gives null with no caps', () => {
  assert.equal(termsOf((m) => delete m.caps), null);
});

test('marketTermsFrom gives null with no resolution, or resolvers that are not a list', () => {
  assert.equal(termsOf((m) => delete m.resolution), null);
  assert.equal(termsOf((m) => (m.resolution.resolvers = '9'.repeat(64))), null);
});

test('marketTermsFrom gives null for an unsafe or string closeAt', () => {
  assert.equal(termsOf((m) => (m.closeAt = Number.MAX_SAFE_INTEGER + 2)), null);
  assert.equal(termsOf((m) => (m.closeAt = String(CLOSE))), null);
});

test('marketTermsFrom gives null for a fractional resolveBy', () => {
  assert.equal(termsOf((m) => (m.resolveBy = F.market.resolveBy + 0.5)), null);
});

test('marketTermsFrom gives null for a maxOrder that is negative, fractional, hex or missing', () => {
  for (const maxOrder of [-1, 1.5, '0x10', '-5', undefined, '1'.repeat(41)]) {
    assert.equal(
      termsOf((m) => (m.caps.maxOrder = maxOrder)),
      null,
      String(maxOrder),
    );
  }
});

test('marketTermsFrom reads a numeric maxOrder like its string', () => {
  assert.equal(termsOf((m) => (m.caps.maxOrder = 500000000))!.maxOrder, BigInt(500_000_000));
});

test('marketTermsFrom takes caps.minOrder when it is a positive decimal string', () => {
  assert.equal(termsOf((m) => (m.caps.minOrder = '2500'))!.minOrder, BigInt(2500));
});

test('marketTermsFrom falls back to one whole token for a minOrder of "0", a number, or a leading zero', () => {
  for (const minOrder of ['0', 2500, '0100', '', '1e3']) {
    assert.equal(termsOf((m) => (m.caps.minOrder = minOrder))!.minOrder, BigInt(1_000_000), String(minOrder));
  }
});

test('marketTermsFrom gives maxPerUser null when it is not a whole number', () => {
  assert.equal(termsOf((m) => (m.caps.maxPerUser = 'lots'))!.maxPerUser, null);
  assert.equal(termsOf((m) => delete m.caps.maxPerUser)!.maxPerUser, null);
});

test('marketTermsFrom keeps only string resolvers', () => {
  assert.deepEqual(termsOf((m) => (m.resolution.resolvers = ['a'.repeat(64), 7, null, 'b'.repeat(64)]))!.resolvers, ['a'.repeat(64), 'b'.repeat(64)]);
});

test('marketTermsFrom reads an optimistic market\'s reporter', () => {
  assert.equal(termsOf((m) => (m.resolution.reporter = 'c'.repeat(64)))!.reporter, 'c'.repeat(64));
});

test('marketTermsFrom reads createdBy only when it is a 64-hex id', () => {
  assert.equal(termsOf((m) => (m.createdBy = 'd'.repeat(64)))!.createdBy, 'd'.repeat(64));
  assert.equal(termsOf((m) => (m.createdBy = 'D'.repeat(64)))!.createdBy, null);
  assert.equal(termsOf((m) => (m.createdBy = 42))!.createdBy, null);
});

// ── marketFillFeeBps ───────────────────────────────────────────────────────────

const master = (bend: (m: any) => void = () => {}) => {
  const m = clone(F.master);
  bend(m);
  return m;
};

test('marketFillFeeBps reads the tenant\'s market.fill rate', () => {
  assert.equal(marketFillFeeBps(master()), 100);
});

test('marketFillFeeBps is 0 when the master names no market.fill rate', () => {
  assert.equal(marketFillFeeBps(master((m) => delete m.feeConfig.rates['market.fill'])), 0);
  assert.equal(marketFillFeeBps(master((m) => delete m.feeConfig)), 0);
});

test('marketFillFeeBps accepts 0 and 10000 basis points', () => {
  assert.equal(marketFillFeeBps(master((m) => (m.feeConfig.rates['market.fill'].bps = 0))), 0);
  assert.equal(marketFillFeeBps(master((m) => (m.feeConfig.rates['market.fill'].bps = 10000))), 10000);
});

test('marketFillFeeBps is null (unknown, never sign from it) for a malformed or out-of-range rate', () => {
  for (const bps of [-1, 10001, 1.5, '100', null, undefined]) {
    assert.equal(marketFillFeeBps(master((m) => (m.feeConfig.rates['market.fill'].bps = bps))), null, String(bps));
  }
});

test('marketFillFeeBps is null for a stream that is not a tenant master', () => {
  assert.equal(marketFillFeeBps(master((m) => (m.kind = 'varnir.market'))), null);
  assert.equal(marketFillFeeBps(null), null);
});

// ── marketTradeBlock ───────────────────────────────────────────────────────────

test('marketTradeBlock refuses a master of another tenant', () => {
  assert.equal(marketTradeBlock(F.market, master((m) => (m.tenantId = OTHER)), NOW), "Markets - the tenant stream is not this market's tenant master");
});

test('marketTradeBlock refuses a stream that is not a tenant master, even with the right id', () => {
  assert.equal(marketTradeBlock(F.market, master((m) => (m.kind = 'varnir.market')), NOW), "Markets - the tenant stream is not this market's tenant master");
});

test('marketTradeBlock with no master at all says trade is not enabled (ceiling off)', () => {
  assert.equal(marketTradeBlock(F.market, null, NOW), 'Markets - Varnir has not enabled trade for this tenant (ceiling off)');
});

test('marketTradeBlock refuses a sub-tenant (a master with a parentId)', () => {
  assert.equal(marketTradeBlock(F.market, master((m) => (m.parentId = OTHER)), NOW), 'Markets - sub-tenants cannot run markets in v1');
});

test('marketTradeBlock does not treat a parentId of null as a sub-tenant', () => {
  assert.equal(marketTradeBlock(F.market, master((m) => (m.parentId = null)), NOW), null);
});

test('marketTradeBlock treats a master with no suspended flag as suspended', () => {
  assert.equal(marketTradeBlock(F.market, master((m) => delete m.suspended), NOW), 'Markets - this tenant is suspended');
});

test('marketTradeBlock: the ceiling caps the mode, so a tenant asking for more than trade still trades', () => {
  assert.equal(marketTradeBlock(F.market, master((m) => ((m.markets.mode = 'resolve'), (m.markets.ceiling = 'trade'))), NOW), null);
});

test('marketTradeBlock: a mode below trade is refused even when the ceiling allows more', () => {
  assert.equal(marketTradeBlock(F.market, master((m) => ((m.markets.mode = 'off'), (m.markets.ceiling = 'resolve'))), NOW), "Markets - this tenant's markets mode is off: trade is needed");
});

test('marketTradeBlock reads an unknown mode as off', () => {
  assert.equal(marketTradeBlock(F.market, master((m) => (m.markets.mode = 'everything')), NOW), "Markets - this tenant's markets mode is off: trade is needed");
});

test('marketTradeBlock reads markets given as an array as no settings (ceiling off)', () => {
  assert.equal(marketTradeBlock(F.market, master((m) => (m.markets = [m.markets])), NOW), 'Markets - Varnir has not enabled trade for this tenant (ceiling off)');
});

test('marketTradeBlock: a pausedAt of null on the tenant or the market is not a pause', () => {
  assert.equal(marketTradeBlock({...F.market, pausedAt: null}, master((m) => (m.markets.pausedAt = null)), NOW), null);
});

test('marketTradeBlock: a market paused at time 0 is paused', () => {
  assert.equal(marketTradeBlock({...F.market, pausedAt: 0}, master(), NOW), 'Markets - this market is paused');
});

test('marketTradeBlock: one millisecond before the close the market is open', () => {
  assert.equal(marketTradeBlock(F.market, master(), CLOSE - 1), null);
});

// ── marketPartyRefusal ─────────────────────────────────────────────────────────

const USER = F.maker;
const KEY = marketEligibilityKey(TENANT, USER);
/** The maker's eligibility record (GB, trade, epoch 0, unexpired at NOW), bent by `bend`. */
const userState = (bend: (el: any) => void = () => {}) => {
  const s = clone(F.makerState);
  bend(s.el[KEY]);
  return s;
};
const party = (opts: {market?: any; master?: any; state?: any; now?: number} = {}) =>
  marketPartyRefusal(opts.market === undefined ? F.market : opts.market, opts.master ?? master(), TENANT, USER, opts.state ?? userState(), opts.now ?? NOW, 'The maker');

test('marketPartyRefusal accepts the fixture maker', () => {
  assert.equal(party(), null);
});

test('marketPartyRefusal refuses a user with no record of this tenant', () => {
  assert.equal(marketPartyRefusal(F.market, master(), OTHER, USER, userState(), NOW, 'The maker'), 'Markets - The maker holds no eligibility record of this tenant');
});

test('marketPartyRefusal refuses when the eligibility map is an array or the record is not an object', () => {
  assert.equal(party({state: {el: [userState().el[KEY]]}}), 'Markets - The maker holds no eligibility record of this tenant');
  assert.equal(party({state: {el: {[KEY]: 'trade'}}}), 'Markets - The maker holds no eligibility record of this tenant');
  assert.equal(marketPartyRefusal(F.market, master(), TENANT, USER, null, NOW, 'The maker'), 'Markets - The maker holds no eligibility record of this tenant');
});

test('marketPartyRefusal refuses a record with no jurisdiction, or a malformed one', () => {
  for (const j of [undefined, '', 'gb', 'GBR', 'GB-', 'GB-ABCD', 7]) {
    assert.equal(party({state: userState((el) => (el.j = j))}), "Markets - The maker's eligibility record has no jurisdiction", String(j));
  }
});

test('marketPartyRefusal accepts a sub-national jurisdiction (GB-SCT)', () => {
  assert.equal(party({state: userState((el) => (el.j = 'GB-SCT'))}), null);
});

test('marketPartyRefusal refuses a jurisdiction on Varnir\'s floor deny list', () => {
  assert.equal(party({state: userState((el) => (el.j = 'KP'))}), 'Markets - The maker is in a jurisdiction this tenant may not serve');
});

test('marketPartyRefusal refuses a region of a denied country (US-CA under US)', () => {
  assert.equal(party({state: userState((el) => (el.j = 'US-CA'))}), 'Markets - The maker is in a jurisdiction this tenant may not serve');
});

test('marketPartyRefusal: a deny entry covers only itself and its regions, not codes it is a prefix of', () => {
  // AU must not be denied by an entry "A", nor by an entry "AUS".
  assert.equal(party({master: master((m) => (m.markets.denyJ = ['A', 'AUS'])), state: userState((el) => (el.j = 'AU'))}), null);
});

test('marketPartyRefusal refuses a jurisdiction outside the tenant\'s allow list', () => {
  assert.equal(party({master: master((m) => (m.markets.allowJ = ['FR', 'DE']))}), "Markets - The maker is outside the tenant's allowed jurisdictions");
});

test('marketPartyRefusal accepts a region of a country on the tenant\'s allow list', () => {
  assert.equal(party({master: master((m) => (m.markets.allowJ = ['GB'])), state: userState((el) => (el.j = 'GB-WLS'))}), null);
});

test('marketPartyRefusal refuses a jurisdiction outside the market\'s allow list', () => {
  assert.equal(party({market: {...F.market, allowJ: ['FR']}}), "Markets - The maker is outside this market's allowed jurisdictions");
});

test('marketPartyRefusal skips the market allow list for a tenant-wide check (market null)', () => {
  assert.equal(party({market: null}), null);
});

test('marketPartyRefusal refuses a record that expires exactly now', () => {
  assert.equal(party({now: userState().el[KEY].expires}), "Markets - The maker's eligibility has expired");
});

test('marketPartyRefusal accepts a record one millisecond before it expires', () => {
  assert.equal(party({now: userState().el[KEY].expires - 1}), null);
});

test('marketPartyRefusal refuses a record whose expiry is not a whole number', () => {
  assert.equal(party({state: userState((el) => (el.expires = String(el.expires)))}), "Markets - The maker's eligibility has expired");
});

test('marketPartyRefusal refuses a record of an older epoch than the tenant\'s', () => {
  assert.equal(party({master: master((m) => (m.markets.eligibilityEpoch = 1))}), "Markets - The maker's eligibility was revoked");
});

test('marketPartyRefusal reads a malformed tenant epoch as 0', () => {
  assert.equal(party({master: master((m) => (m.markets.eligibilityEpoch = '1'))}), null);
  assert.equal(party({master: master((m) => delete m.markets.eligibilityEpoch)}), null);
});

test('marketPartyRefusal refuses a record with an epoch given as a string', () => {
  assert.equal(party({state: userState((el) => (el.epoch = '0'))}), "Markets - The maker's eligibility was revoked");
});

test('marketPartyRefusal refuses a record whose tier is not trade', () => {
  for (const tier of ['view', 'TRADE', undefined]) {
    assert.equal(party({state: userState((el) => (el.tier = tier))}), "Markets - The maker's eligibility does not allow trading", String(tier));
  }
});

// ── marketFinality: the malformed-resolution defaults ──────────────────────────

const optimistic = (resolution: any) => ({closeAt: CLOSE, resolveBy: F.market.resolveBy, resolution: {kind: 'optimistic', ...resolution}});

test('finality: a dispute inside the arbiters\' window is pending', () => {
  assert.deepEqual(marketFinality(optimistic({dispute: {at: NOW}, escalation: {windowMs: 1000}}), NOW + 999), {state: 'pending', outcome: null, phase: 'disputed'});
});

test('finality: a dispute at the end of the arbiters\' window is INVALID by timeout', () => {
  assert.deepEqual(marketFinality(optimistic({dispute: {at: NOW}, escalation: {windowMs: 1000}}), NOW + 1000), {state: 'final', outcome: 'INVALID', phase: 'timeout'});
});

test('finality: a malformed escalation window reads as 0, so the dispute has timed out (never stuck)', () => {
  assert.deepEqual(marketFinality(optimistic({dispute: {at: NOW}, escalation: {windowMs: '1000'}}), NOW), {state: 'final', outcome: 'INVALID', phase: 'timeout'});
});

test('finality: a missing escalation reads as a 0 window', () => {
  assert.deepEqual(marketFinality(optimistic({dispute: {at: NOW}}), NOW), {state: 'final', outcome: 'INVALID', phase: 'timeout'});
});

test('finality: a malformed dispute time reads as 0, so the dispute has timed out', () => {
  assert.deepEqual(marketFinality(optimistic({dispute: {at: 'now'}, escalation: {windowMs: 1000}}), NOW), {state: 'final', outcome: 'INVALID', phase: 'timeout'});
});

test('finality: a proposal with a malformed dispute window is final at once', () => {
  assert.deepEqual(marketFinality(optimistic({proposal: {outcome: 'YES', at: NOW}, disputeWindowMs: 'x'}), NOW), {state: 'final', outcome: 'YES', phase: 'undisputed'});
});

test('finality: a set market\'s proposal inside its window is pending, after it final as voted', () => {
  const m = {closeAt: CLOSE, resolveBy: F.market.resolveBy, resolution: {kind: 'set', proposal: {outcome: 'NO', at: NOW}, disputeWindowMs: 10}};
  assert.deepEqual(marketFinality(m, NOW + 9), {state: 'pending', outcome: 'NO', phase: 'proposed'});
  assert.deepEqual(marketFinality(m, NOW + 10), {state: 'final', outcome: 'NO', phase: 'voted'});
});

test('finality: a ruling on a set market is ignored (only optimistic markets are ruled)', () => {
  const m = {closeAt: CLOSE, resolveBy: F.market.resolveBy, resolution: {kind: 'set', ruling: {outcome: 'YES'}}};
  assert.deepEqual(marketFinality(m, NOW), {state: 'open', outcome: null, phase: null});
});

test('finality: a latched settlement with an unknown phase reads voted when there was a proposal, else no-answer', () => {
  const base = {closeAt: CLOSE, resolveBy: F.market.resolveBy, settled: {outcome: 'YES', phase: 'magic'}};
  assert.deepEqual(marketFinality({...base, resolution: {proposal: {outcome: 'YES', at: 1}}}, NOW), {state: 'final', outcome: 'YES', phase: 'voted'});
  assert.deepEqual(marketFinality({...base, resolution: {}}, NOW), {state: 'final', outcome: 'YES', phase: 'no-answer'});
});

test('finality: a settlement with an outcome outside YES/NO/INVALID is not final', () => {
  assert.deepEqual(marketFinality({closeAt: CLOSE, resolveBy: F.market.resolveBy, settled: {outcome: 'MAYBE'}}, NOW), {state: 'open', outcome: null, phase: null});
});

test('finality: at resolveBy with no answer the market is INVALID by rule; one millisecond before, closed', () => {
  const m = {closeAt: CLOSE, resolveBy: F.market.resolveBy};
  assert.deepEqual(marketFinality(m, F.market.resolveBy - 1), {state: 'closed', outcome: null, phase: null});
  assert.deepEqual(marketFinality(m, F.market.resolveBy), {state: 'final', outcome: 'INVALID', phase: 'no-answer'});
});

test('finality: a resolution of null reads as no resolution (open before the close)', () => {
  assert.deepEqual(marketFinality({closeAt: CLOSE, resolveBy: F.market.resolveBy, resolution: null}, NOW), {state: 'open', outcome: null, phase: null});
});

test('finality: a dispute with an escalation of null reads as a 0 window (timed out)', () => {
  assert.deepEqual(marketFinality(optimistic({dispute: {at: NOW}, escalation: null}), NOW), {state: 'final', outcome: 'INVALID', phase: 'timeout'});
});

test('finality: a malformed dispute time reads as exactly 0: final at window end, not one millisecond later', () => {
  assert.deepEqual(marketFinality(optimistic({dispute: {at: 'x'}, escalation: {windowMs: 1000}}), 1000), {state: 'final', outcome: 'INVALID', phase: 'timeout'});
});

test('finality: a latched settlement keeps the first phase in the list (proposed)', () => {
  assert.deepEqual(marketFinality({closeAt: CLOSE, resolveBy: F.market.resolveBy, settled: {outcome: 'NO', phase: 'proposed'}}, NOW), {state: 'final', outcome: 'NO', phase: 'proposed'});
});

// ── more bent shapes, each pinning one guard the mutation run showed open ────

test('checkMarketOrder refuses a leg given as a string with the missing message', () => {
  const o: any = good();
  o.give = 'TRX-NILE 4000000';
  assert.equal(checkMarketOrder(o, terms()), 'Markets - Order give is missing');
});

test('checkMarketOrder refuses a position-looking token on a non-market network', () => {
  // Both legs on the collateral network; one carries a token spelled like this market's position.
  const o = good({side: 'sell'});
  o.give.network = F.market.collateral.network;
  assert.equal(checkMarketOrder(o, terms()), NOT_THIS);
});

test('checkMarketOrder refuses a fee that is a function carrying the right tenant (not a plain object)', () => {
  const o: any = good();
  const fee = () => 0;
  Object.assign(fee, {tenant: TENANT, maxBps: 100});
  o.fee = fee;
  assert.equal(checkMarketOrder(o, terms()), FEE_TENANT);
});

test('readMarketOrder gives null when a position-looking token sits on a non-market network (give)', () => {
  assert.equal(readMarketOrder({give: {network: 'SEP', token: `${MARKET}.yes`, amount: '100'}, want: {network: 'SEP', token: 'native', amount: '40'}}), null);
});

test('readMarketOrder gives null when a position-looking token sits on a non-market network (want)', () => {
  assert.equal(readMarketOrder({give: {network: 'SEP', token: 'native', amount: '40'}, want: {network: 'SEP', token: `${MARKET}.yes`, amount: '100'}}), null);
});

test('marketTermsFrom reads a numeric maxOrder of 0 as 0, not as malformed', () => {
  assert.equal(termsOf((m) => (m.caps.maxOrder = 0))!.maxOrder, BigInt(0));
});

test('marketPartyRefusal refuses a jurisdiction on the deny list when it is not the first entry', () => {
  assert.equal(party({master: master((m) => (m.markets.denyJ = ['FR', 'GB']))}), 'Markets - The maker is in a jurisdiction this tenant may not serve');
});

test('marketPartyRefusal applies a tenant allow list of one entry', () => {
  assert.equal(party({master: master((m) => (m.markets.allowJ = ['FR']))}), "Markets - The maker is outside the tenant's allowed jurisdictions");
});

test('marketPartyRefusal with no master at all (a tenant-wide read that failed) applies no lists and epoch 0', () => {
  assert.equal(marketPartyRefusal(F.market, null, TENANT, USER, userState(), NOW, 'The maker'), null);
});

test('marketPartyRefusal with a master that has no markets settings applies no lists and epoch 0', () => {
  assert.equal(party({master: master((m) => delete m.markets)}), null);
});
