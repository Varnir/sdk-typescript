/**
 * Address-poisoning rule (src/address-lookalike.ts): shared vectors in lookalike-vectors.json (the SDK ports copy them),
 * plus the properties the vectors cannot show: nothing throws on hostile input, it is fast on a long known list, and
 * the thresholds are the plan's (3 + 4 strong, 2 + 2 weak).
 */
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import {LOOKALIKE_STRONG, LOOKALIKE_WEAK, comparablePart, findLookalike, sameL1Address} from '../src/address-lookalike';

interface Vector {name: string; network: string; candidate: string; known: string[]; expect: {of: string; level: string; start: number; end: number} | null}
const vectors = JSON.parse(readFileSync(new URL('./lookalike-vectors.json', import.meta.url), 'utf8')) as Vector[];

for (const v of vectors) {
  test(`vector: ${v.name}`, () => {
    assert.deepEqual(findLookalike(v.network, v.candidate, v.known), v.expect);
  });
}

test('the thresholds are the plan\'s', () => {
  assert.deepEqual({...LOOKALIKE_STRONG}, {start: 3, end: 4});
  assert.deepEqual({...LOOKALIKE_WEAK}, {start: 2, end: 2});
});

test('a trusted list that is not an array never throws', () => {
  for (const bad of [null, undefined, 'x', 5, {}]) assert.equal(findLookalike('sep', '0x' + '1'.repeat(40), bad as unknown as string[]), null);
  assert.equal(findLookalike('sep', '0x' + '1'.repeat(40), [null as unknown as string, 7 as unknown as string, '   ']), null);
});

test('hostile input never throws, on every kind of network', () => {
  for (const network of ['niles', 'btc-signet']) {
    for (const bad of ['', '\u200b0x' + '1'.repeat(40), '0x' + '1'.repeat(39) + '\u00a0', 'TJRab\uFF11', '\uFF10x' + '1'.repeat(40), 'tb1q' + '\u0430'.repeat(40)]) {
      assert.doesNotThrow(() => findLookalike(network, bad, [bad, 'T' + 'a'.repeat(33)]));
      assert.equal(findLookalike(network, bad, ['T' + 'a'.repeat(33)]), null);
    }
  }
});

test('hostile input never throws', () => {
  for (const bad of ['', ' ', '\u0000', '0x', 'T', '0x' + 'g'.repeat(40), 'a'.repeat(10_000), '🙂'.repeat(50), '__proto__', null as unknown as string, 42 as unknown as string]) {
    assert.doesNotThrow(() => findLookalike('sep', bad, [bad]));
    assert.equal(findLookalike('sep', bad, ['0x' + '1'.repeat(40)]), null);
    assert.equal(comparablePart('sep', bad), null);
  }
});

test('surrounding whitespace is ignored', () => {
  const k = '0x1234567890abcdef1234567890abcdef12345678';
  assert.equal(sameL1Address('sep', ` ${k}\n`, k), true);
});

test('fast on a long known list (the client scans every address the user has used)', () => {
  const known = Array.from({length: 5000}, (_, i) => '0x' + i.toString(16).padStart(40, '0'));
  const t0 = Date.now();
  findLookalike('sep', '0x' + 'abc' + 'd'.repeat(33) + 'ef01', known);
  assert.ok(Date.now() - t0 < 100, `took ${Date.now() - t0} ms`);
});
