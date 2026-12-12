// Run with: npx tsx examples/invoice-stress-lib.test.ts (from the package root)
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {
  classifyError,
  hybridWantsNewWallet,
  parseArgs,
  percentile,
  runPool,
  summarize,
  uniqueAmount,
  type Sample,
} from './invoice-stress-lib.js';

test('parseArgs: defaults run every mode with cancelling on', () => {
  const options = parseArgs([]);
  assert.deepEqual(options.modes, ['new', 'same', 'hybrid']);
  assert.equal(options.cancel, true);
});

test('parseArgs: reads every flag', () => {
  const options = parseArgs(['--mode', 'same,hybrid', '--count', '50', '--concurrency', '8', '--chain', 'sep',
    '--currency', 'USDT', '--pool', '3', '--new-every', '5', '--keep', '--json', 'out.json']);
  assert.deepEqual(options, {modes: ['same', 'hybrid'], count: 50, concurrency: 8, chain: 'sep', currency: 'USDT',
    pool: 3, newEvery: 5, cancel: false, json: 'out.json'});
});

test('parseArgs: refuses bad values', () => {
  assert.throws(() => parseArgs(['--mode', 'fast']), /--mode/);
  assert.throws(() => parseArgs(['--count', '0']), /--count/);
  assert.throws(() => parseArgs(['--currency', 'BTC']), /--currency/);
  assert.throws(() => parseArgs(['--nope']), /Unknown option/);
});

test('uniqueAmount: distinct within a run, and valid positive decimals', () => {
  const amounts = Array.from({length: 500}, (_, i) => uniqueAmount(7, i));
  assert.equal(new Set(amounts).size, 500);
  assert.equal(uniqueAmount(7, 0), '100.007');
  assert.ok(amounts.every((a) => Number(a) > 0));
});

test('hybridWantsNewWallet: every Nth invoice', () => {
  const picks = Array.from({length: 8}, (_, i) => hybridWantsNewWallet(i, 4));
  assert.deepEqual(picks, [false, false, false, true, false, false, false, true]);
});

test('runPool: never exceeds the concurrency and keeps order', async () => {
  let inFlight = 0;
  let peak = 0;
  const results = await runPool(10, 3, async (i) => {
    inFlight++;
    peak = Math.max(peak, inFlight);
    await new Promise((r) => setTimeout(r, 5));
    inFlight--;
    return i * 2;
  });
  assert.equal(peak, 3);
  assert.deepEqual(results, [0, 2, 4, 6, 8, 10, 12, 14, 16, 18]);
});

test('classifyError: sorts refusals by kind', () => {
  assert.equal(classifyError(Object.assign(new Error('Plan limit reached'), {code: 'PLAN_LIMIT'})), 'PLAN_LIMIT');
  assert.equal(classifyError(new Error('Too many requests')), 'RATE_LIMITED');
  assert.equal(classifyError(new Error('An unpaid invoice for this exact amount (1 native) already exists on this wallet')), 'COLLISION');
  assert.equal(classifyError(new Error('A signed request is required to raise an invoice.')), 'AUTH');
  assert.equal(classifyError(new Error('Vote Failure - "Key already assigned"')), 'WALLET_CLAIM_CLASH');
  assert.equal(classifyError(new Error('boom')), 'OTHER');
});

test('percentile and summarize: latency from successes only', () => {
  assert.equal(percentile([10, 20, 30, 40], 50), 20);
  assert.equal(percentile([10, 20, 30, 40], 90), 40);
  const samples: Sample[] = [
    {mode: 'same', wallet: 'reused', index: 0, ms: 100, ok: true},
    {mode: 'same', wallet: 'reused', index: 1, ms: 300, ok: true},
    {mode: 'same', wallet: 'reused', index: 2, ms: 5, ok: false, error: 'RATE_LIMITED'},
  ];
  const summary = summarize(samples, 2000);
  assert.equal(summary.ok, 2);
  assert.equal(summary.failed, 1);
  assert.equal(summary.p50, 100);
  assert.equal(summary.mean, 200);
  assert.equal(summary.perSecond, 1);
  assert.deepEqual(summary.errors, {RATE_LIMITED: 1});
});
