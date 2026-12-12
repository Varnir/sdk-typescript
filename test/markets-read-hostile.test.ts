/**
 * Reading a market stream that is not what the contract writes (src/markets.ts readVarnirMarket, src/markets-rules.ts
 * marketTermsFrom). The node quorum can be one node (a one-node network, or nodeReadQuorum 1), so the reader must
 * take any JSON: it gives null for a stream that is not a market, and otherwise a VarnirMarket whose fields keep
 * their declared types. It must never throw, and never spend seconds on one stream.
 *
 * The fuzz is seeded (mulberry32), dependency-free, and prints the seed and the bent path on a failure, like the
 * other property tests in the repo (the test-coverage plan section 4.2).
 */
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {readVarnirMarket} from '../src/markets';
import {marketTermsFrom} from '../src/markets-rules';

const here = dirname(fileURLToPath(import.meta.url));
const V = JSON.parse(readFileSync(join(here, '../vectors/markets.json'), 'utf8'));
const F = V.fixture;
const MARKET: string = F.market.marketId;
const NOW: number = F.now;
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v));

function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ── collateral decimals: the one field the reader turns into a BigInt exponent ──

const noMinOrder = (decimals: unknown) => {
  const m = clone(F.market);
  m.collateral.decimals = decimals;
  delete m.caps.minOrder;
  return m;
};

test('marketTermsFrom: negative collateral decimals is not a market (null), not a RangeError', () => {
  assert.equal(marketTermsFrom(MARKET, noMinOrder(-1)), null);
  assert.equal(marketTermsFrom(MARKET, noMinOrder(-0.0)) !== null, true, '-0 is the integer 0');
});

test('marketTermsFrom: collateral decimals above any token the registry can hold (36) is null, at once', () => {
  // 10n ** 1e9 runs ~18 s of CPU before V8 gives up with "Maximum BigInt size exceeded"; 3e6 builds a 3-million-digit
  // minOrder in ~0.5 s. A market's collateral is one of COLLATERAL_KNOWN (6 or 18 decimals) and Varnir.TokenRegistry
  // caps every token at 36, so anything above is not a market stream the contract wrote.
  for (const d of [37, 3e6, 1e9, Number.MAX_SAFE_INTEGER]) {
    const t0 = performance.now();
    assert.equal(marketTermsFrom(MARKET, noMinOrder(d)), null, `decimals ${d}`);
    assert.ok(performance.now() - t0 < 50, `decimals ${d} took ${(performance.now() - t0).toFixed(0)} ms`);
  }
});

test('marketTermsFrom: every decimals 0..36 is read, and minOrder defaults to one whole token', () => {
  for (let d = 0; d <= 36; d++) {
    const t = marketTermsFrom(MARKET, noMinOrder(d));
    assert.ok(t, `decimals ${d}`);
    assert.equal(t.minOrder, BigInt(10) ** BigInt(d), `decimals ${d}`);
  }
  // A caps.minOrder present wins over the default, whatever the decimals.
  const m = clone(F.market);
  m.collateral.decimals = 18;
  m.caps.minOrder = '100';
  assert.equal(marketTermsFrom(MARKET, m)!.minOrder, BigInt(100));
});

test('readVarnirMarket: a stream with hostile decimals is null, so listMarkets reports it instead of throwing', () => {
  assert.equal(readVarnirMarket(MARKET, noMinOrder(-1), F.master, NOW), null);
  assert.equal(readVarnirMarket(MARKET, noMinOrder(1e9), F.master, NOW), null);
});

// ── specific bends of a readable market ──

test('readVarnirMarket: optional fields of the wrong type read as their empty value, never as the bad value', () => {
  const m = clone(F.market);
  m.question = 42;
  m.rules = {x: 1};
  m.createdAt = 1.5;
  m.allowJ = ['US', 7, null, 'GB'];
  m.caps.maxCollateral = 1e300;
  m.locked = '-5';
  m.supply = {yes: '10', no: 'x'};
  m.pausedAt = '1700000000000';
  m.settled = {outcome: 7, at: 5};
  m.resolution.kind = 'OPTIMISTIC';
  m.resolution.threshold = '1';
  m.resolution.bond = '1e6';
  m.resolution.disputeWindowMs = -0.5;
  const r = readVarnirMarket(MARKET, m, F.master, NOW)!;
  assert.equal(r.question, '');
  assert.equal(r.rules, '');
  assert.equal(r.createdAt, null);
  assert.deepEqual(r.allowJ, ['US', 'GB']);
  assert.equal(r.caps.maxCollateral, null);
  assert.equal(r.locked, null);
  assert.equal(r.supply, null, 'a half-readable supply is not shown as one side');
  assert.equal(r.pausedAt, null, 'a string pausedAt is not a time');
  assert.equal(r.settled, null);
  assert.equal(r.resolution.kind, 'set', 'only the exact word optimistic is optimistic');
  assert.equal(r.resolution.threshold, null);
  assert.equal(r.resolution.bond, null);
  assert.equal(r.resolution.disputeWindowMs, 0);
});

test('readVarnirMarket: votes keep only well-formed entries, in time order, ties by identity', () => {
  const m = clone(F.market);
  const a = 'a'.repeat(64);
  const b = 'b'.repeat(64);
  const c = 'c'.repeat(64);
  m.resolution.votes = {
    [c]: {outcome: 'YES', at: 10},
    [b]: {outcome: 'NO', at: 5, evidenceHash: 7},
    [a]: {outcome: 'YES', at: 10, evidenceHash: 'e'},
    bad1: null,
    bad2: 'YES',
    bad3: {outcome: 1, at: 1},
    late: {outcome: 'NO', at: 'soon'},
  };
  const r = readVarnirMarket(MARKET, m, F.master, NOW)!;
  assert.deepEqual(
    r.resolution.votes.map((v) => [v.identity, v.at, v.evidenceHash]),
    [
      ['late', 0, ''],
      [b, 5, ''],
      [a, 10, 'e'],
      [c, 10, ''],
    ],
  );
});

test('readVarnirMarket: proposal, dispute and ruling need their key field, else null', () => {
  const m = clone(F.market);
  m.resolution.proposal = {at: 5};
  m.resolution.dispute = {at: 5};
  m.resolution.ruling = {outcome: null};
  let r = readVarnirMarket(MARKET, m, F.master, NOW)!;
  assert.deepEqual([r.resolution.proposal, r.resolution.dispute, r.resolution.ruling], [null, null, null]);
  m.resolution.proposal = {outcome: 'YES', at: 'x', by: 3, evidenceHash: 4};
  m.resolution.dispute = {by: 'd', at: null};
  m.resolution.ruling = {outcome: 'NO'};
  r = readVarnirMarket(MARKET, m, F.master, NOW)!;
  assert.deepEqual(r.resolution.proposal, {outcome: 'YES', at: 0, by: null, evidenceHash: null});
  assert.deepEqual(r.resolution.dispute, {by: 'd', at: 0});
  assert.deepEqual(r.resolution.ruling, {outcome: 'NO'});
});

test('readVarnirMarket: no master read means tradeBlock and fillFeeBps are unknown (null), not "open"', () => {
  for (const master of [null, undefined, 'x', 0]) {
    const r = readVarnirMarket(MARKET, clone(F.market), master, NOW)!;
    assert.equal(r.tenantRead, false);
    assert.equal(r.tradeBlock, null);
    assert.equal(r.fillFeeBps, null);
  }
  const r = readVarnirMarket(MARKET, clone(F.market), F.master, NOW, false)!;
  assert.equal(r.tenantRead, true);
  assert.equal(r.confirmed, false);
});

test('readVarnirMarket: another stream id, kind or tenant type is null', () => {
  assert.equal(readVarnirMarket('2'.repeat(64), clone(F.market), F.master, NOW), null);
  for (const bend of [(m: any) => (m.kind = 'varnir.tenant'), (m: any) => (m.tenantId = 7), (m: any) => (m.closeAt = '1'), (m: any) => (m.caps = null), (m: any) => (m.resolution.resolvers = 'x')]) {
    const m = clone(F.market);
    bend(m);
    assert.equal(readVarnirMarket(MARKET, m, F.master, NOW), null, String(bend));
  }
  for (const s of [null, undefined, 0, '', [], 'varnir.market']) assert.equal(readVarnirMarket(MARKET, s, F.master, NOW), null, JSON.stringify(s));
});

// ── seeded fuzz: bend one to four fields at a time, over the market and the master ──

const HOSTILE: unknown[] = [
  null,
  undefined,
  0,
  -1,
  -0,
  1.5,
  NaN,
  Infinity,
  -Infinity,
  Number.MAX_SAFE_INTEGER,
  Number.MAX_SAFE_INTEGER + 2,
  1e300,
  37,
  1e9,
  '',
  '0',
  '1',
  '-1',
  '1e6',
  ' 5',
  '9'.repeat(41),
  '9'.repeat(61),
  'YES',
  'NO',
  'INVALID',
  'optimistic',
  'trade',
  'x'.repeat(10_000),
  true,
  false,
  [],
  [1, 'a'],
  {},
  {outcome: 'YES', at: 1},
  {by: 'x'},
  {yes: '1', no: '1'},
  {__proto__: {outcome: 'YES'}},
];

const PATHS = [
  ['question'],
  ['rules'],
  ['closeAt'],
  ['resolveBy'],
  ['createdAt'],
  ['createdBy'],
  ['collateral'],
  ['collateral', 'decimals'],
  ['collateral', 'network'],
  ['caps'],
  ['caps', 'minOrder'],
  ['caps', 'maxOrder'],
  ['caps', 'maxPerUser'],
  ['caps', 'maxCollateral'],
  ['allowJ'],
  ['resolution'],
  ['resolution', 'kind'],
  ['resolution', 'resolvers'],
  ['resolution', 'reporter'],
  ['resolution', 'threshold'],
  ['resolution', 'votes'],
  ['resolution', 'proposal'],
  ['resolution', 'dispute'],
  ['resolution', 'ruling'],
  ['resolution', 'escalation'],
  ['resolution', 'bond'],
  ['resolution', 'disputeWindowMs'],
  ['settled'],
  ['pausedAt'],
  ['locked'],
  ['supply'],
  ['supply', 'yes'],
];
const MASTER_PATHS = [['kind'], ['tenantId'], ['suspended'], ['parentId'], ['markets'], ['markets', 'ceiling'], ['markets', 'mode'], ['markets', 'pausedAt'], ['feeConfig'], ['feeConfig', 'rates', 'market.fill']];

function setPath(obj: any, path: string[], value: unknown): void {
  let o = obj;
  for (let i = 0; i < path.length - 1; i++) {
    if (!o[path[i]!] || typeof o[path[i]!] !== 'object') o[path[i]!] = {};
    o = o[path[i]!];
  }
  if (value === undefined) delete o[path[path.length - 1]!];
  else o[path[path.length - 1]!] = value;
}

const DIGITS = /^[0-9]{1,60}$/;
const isSafeOrNull = (v: unknown) => v === null || Number.isSafeInteger(v);

function checkShape(m: NonNullable<ReturnType<typeof readVarnirMarket>>, where: string): void {
  assert.equal(typeof m.question, 'string', where);
  assert.equal(typeof m.rules, 'string', where);
  assert.ok(Number.isSafeInteger(m.closeAt) && Number.isSafeInteger(m.resolveBy), where);
  assert.ok(isSafeOrNull(m.createdAt) && isSafeOrNull(m.pausedAt), where);
  assert.ok(Number.isInteger(m.collateral.decimals) && m.collateral.decimals >= 0 && m.collateral.decimals <= 36, where);
  assert.match(m.caps.minOrder, DIGITS, where);
  assert.match(m.caps.maxOrder, /^[0-9]{1,40}$/, where);
  for (const v of [m.caps.maxPerUser, m.caps.maxCollateral, m.locked, m.resolution.bond, m.resolution.disputeBond]) assert.ok(v === null || DIGITS.test(v), `${where}: ${v}`);
  assert.ok(m.allowJ.every((j) => typeof j === 'string'), where);
  assert.ok(m.resolution.kind === 'set' || m.resolution.kind === 'optimistic', where);
  assert.ok(m.resolution.resolvers.every((r) => typeof r === 'string'), where);
  assert.ok(isSafeOrNull(m.resolution.threshold), where);
  assert.ok(Number.isSafeInteger(m.resolution.disputeWindowMs), where);
  for (let i = 0; i < m.resolution.votes.length; i++) {
    const v = m.resolution.votes[i]!;
    assert.ok(typeof v.outcome === 'string' && typeof v.evidenceHash === 'string' && Number.isSafeInteger(v.at), where);
    if (i > 0) assert.ok(m.resolution.votes[i - 1]!.at <= v.at, `${where}: votes out of order`);
  }
  assert.ok(['open', 'closed', 'pending', 'final'].includes(m.finality.state), `${where}: ${m.finality.state}`);
  assert.ok(m.tradeBlock === null || typeof m.tradeBlock === 'string', where);
  assert.ok(m.fillFeeBps === null || (Number.isInteger(m.fillFeeBps) && m.fillFeeBps >= 0 && m.fillFeeBps <= 10000), where);
  assert.ok(m.supply === null || (DIGITS.test(m.supply.yes) && DIGITS.test(m.supply.no)), where);
  assert.ok(m.settled === null || (typeof m.settled.outcome === 'string' && Number.isSafeInteger(m.settled.at)), where);
  // No NaN or Infinity anywhere in the result (JSON would turn them into null without a word).
  JSON.stringify(m, (k, v) => {
    if (typeof v === 'number' && !Number.isFinite(v)) assert.fail(`${where}: ${k} is ${v}`);
    return v;
  });
}

test('readVarnirMarket fuzz: never throws, never slow, null or a well-typed market (seeded)', () => {
  const seed = Number(process.env.FUZZ_SEED ?? 20261114);
  const runs = Number(process.env.FUZZ_RUNS ?? 3000);
  const rand = mulberry32(seed);
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)]!;
  let readable = 0;
  let refused = 0;
  let slowest = 0;
  for (let i = 0; i < runs; i++) {
    const market = clone(F.market);
    const master = clone(F.master);
    const bends: string[] = [];
    const n = 1 + Math.floor(rand() * 4);
    for (let k = 0; k < n; k++) {
      const onMaster = rand() < 0.25;
      const path = pick(onMaster ? MASTER_PATHS : PATHS);
      const value = pick(HOSTILE);
      setPath(onMaster ? master : market, path, value);
      bends.push(`${onMaster ? 'master.' : ''}${path.join('.')}=${typeof value === 'string' && value.length > 20 ? `str(${value.length})` : JSON.stringify(value)}`);
    }
    const now = pick([0, NOW, F.market.closeAt, F.market.resolveBy, Number.MAX_SAFE_INTEGER]);
    const where = `seed ${seed} case ${i}: ${bends.join(', ')} now=${now}`;
    const t0 = performance.now();
    let out: ReturnType<typeof readVarnirMarket>;
    try {
      out = readVarnirMarket(MARKET, market, master, now);
    } catch (e) {
      assert.fail(`${where}: threw ${e instanceof Error ? `${e.name}: ${e.message}` : String(e)}`);
    }
    const took = performance.now() - t0;
    slowest = Math.max(slowest, took);
    assert.ok(took < 100, `${where}: took ${took.toFixed(0)} ms`);
    if (out === null) refused++;
    else {
      readable++;
      checkShape(out, where);
    }
  }
  // The generator must reach both outcomes, or the property says nothing.
  assert.ok(readable > runs / 5 && refused > runs / 20, `readable ${readable}, refused ${refused}`);
  assert.ok(slowest < 100, `slowest case ${slowest.toFixed(1)} ms`);
});
