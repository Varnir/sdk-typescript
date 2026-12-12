/**
 * Runs the shared ledger-invoice vectors (../sdk-python/tests/vectors/invoices.json, generated from this package's
 * invoices.ts by generate-invoices.ts) against this package, so the file the other ports check against cannot drift
 * from the reference: invoice ids, index keys, next free amounts, the unsigned create / cancel (with `$expire` from
 * `expireAt`, the builders' own option) in their exact key order, and the refusal parser.
 */
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {buildInvoiceCancel, buildInvoiceCreate, invoiceIdOf, invoiceIndexKey, nextFreeInvoiceAmount, parseInvoiceAmountTaken} from '../src/invoices';

const vectors = JSON.parse(readFileSync(new URL('../vectors/invoices.json', import.meta.url), 'utf8')) as Record<string, any[]>;

test('every vector group is present with its exact count', () => {
  // A regenerated file with fewer or more cases fails here (and in every port's guard).
  assert.deepEqual(Object.fromEntries(Object.entries(vectors).map(([k, v]) => [k, v.length])), {ids: 3, indexKeys: 11, nextFree: 16, creates: 3, cancels: 1, refusals: 8});
});

for (const c of vectors.ids!) test(`invoice id: ${c.umid.slice(0, 12)}`, () => assert.equal(invoiceIdOf(c.umid), c.expected));
for (const c of vectors.indexKeys!) test(`index key: ${c.name}`, () => assert.equal(invoiceIndexKey(c.network, c.token, c.amount), c.expected));
for (const c of vectors.nextFree!) {
  test(`next free amount: ${c.name}`, () => assert.equal(nextFreeInvoiceAmount(c.wallet, c.network, c.token, c.amount, c.now), c.expected));
}
for (const c of vectors.creates!) {
  test(`create tx: ${c.name}`, () => {
    const tx = buildInvoiceCreate({...c.input, expireAt: c.expireAt});
    assert.deepEqual(tx, c.expected);
    // The key order IS the signed bytes.
    assert.equal(JSON.stringify(tx), c.json);
  });
}
for (const c of vectors.cancels!) {
  test(`cancel tx: ${c.name}`, () => {
    const tx = buildInvoiceCancel({...c.input, expireAt: c.expireAt});
    assert.deepEqual(tx, c.expected);
    assert.equal(JSON.stringify(tx), c.json);
  });
}
for (const c of vectors.refusals!) {
  test(`amount-taken refusal: ${c.message.slice(0, 40) || 'empty'}`, () => assert.equal(parseInvoiceAmountTaken(c.message), c.expected));
}
