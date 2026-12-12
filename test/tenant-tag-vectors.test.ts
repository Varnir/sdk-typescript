/**
 * Runs the shared tenant-tag vectors (../sdk-python/tests/vectors/tenant-tag.json) against this package, so the file
 * the other ports copy cannot drift from the reference: every nodeReads case (what each of four scripted nodes answers,
 * the request body, the outcome per id; for quorum 1, every request in order and no node beyond them) and every builds case (the unsigned $tx and its canonical form, or the error code).
 */
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {buildMembershipTransfer, feeBoundShape, identityTenancy, isSwitchOffTagRefusal, membershipTenancyId, proposalEscrowShard} from '../src/tenant-tag';
import {VarnirError} from '../src/errors';
import {canonicalJson, readStreamsFromNodes} from '../src/node-read';

type Answer = {kind: 'transport'} | {kind: 'timeout'} | {kind: 'body'; status: number; body: unknown} | {kind: 'raw'; status: number; text: string};
const vectors = JSON.parse(readFileSync(new URL('../vectors/tenant-tag.json', import.meta.url), 'utf8')) as {
  nodeReads: Array<{name: string; quorum: number; ids: string[]; answers: Answer[]; expected: {requestBody: unknown; result: Record<string, {ok: boolean; doc?: unknown}>; requests?: Array<{node: number; body: unknown}>}}>;
  builds: Array<{name: string; input: Record<string, unknown>; expected: Record<string, any>}>;
  identityTenancy: Array<{name: string; input: {senderId: string; senderState: unknown; master: unknown; parent?: unknown}; expected: {membershipTenancyId: string | null; tenantId: string | null}}>;
  switchOffRefusals: Array<{message: string; expected: boolean}>;
  escrowShards: Array<{name: string; proposal: unknown; expected: string | null}>;
  feeShapes: Array<{name: string; build: string; quoteFee: string; maxFee?: string; expected: {tx?: unknown; canonicalTx?: string; error?: string}}>;
};

test('the vectors are present', () => {
  // Exact counts: a case dropped or added without updating this guard (and every port's) must fail loudly.
  assert.equal(vectors.nodeReads.length, 69);
  assert.equal(vectors.nodeReads.filter((c) => c.quorum === 1).length, 20);
  assert.ok(vectors.nodeReads.every((c) => Number.isInteger(c.quorum) && c.quorum >= 1), 'every case names its quorum');
  assert.ok(vectors.nodeReads.every((c) => (c.quorum === 1) === Array.isArray(c.expected.requests)), 'requests pinned exactly on quorum-1 cases');
  assert.equal(vectors.builds.length, 28);
  assert.equal(vectors.identityTenancy.length, 28);
  assert.equal(vectors.identityTenancy.filter((c) => c.expected.tenantId !== null).length, 4);
  assert.equal(vectors.switchOffRefusals.length, 8);
  assert.equal(vectors.escrowShards.length, 7);
  assert.equal(vectors.feeShapes.length, 13);
  assert.equal(vectors.feeShapes.filter((c) => c.expected.error === 'VALIDATION').length, 2);
});

test('fee shape vectors', () => {
  for (const c of vectors.feeShapes) {
    const input = vectors.builds.find((b) => b.name === c.build)!.input;
    const built = buildMembershipTransfer(input as any);
    assert.equal(built.quote.fee, c.quoteFee, c.name);
    try {
      const tx = feeBoundShape(built.tx, c.quoteFee, c.maxFee);
      assert.equal(canonicalJson(tx), c.expected.canonicalTx, c.name);
      assert.equal(JSON.stringify(tx), JSON.stringify(c.expected.tx), `${c.name}: key order`);
    } catch (e) {
      if (!(e instanceof VarnirError)) throw e;
      assert.equal(e.code, c.expected.error, c.name);
    }
  }
});
for (const c of vectors.identityTenancy) {
  test(`identity tenancy vector: ${c.name}`, () => {
    assert.equal(membershipTenancyId(c.input.senderState), c.expected.membershipTenancyId);
    assert.equal(identityTenancy(c.input.senderId, c.input.senderState, c.input.master, c.input.parent), c.expected.tenantId);
  });
}

test('switch-off refusal and escrow shard vectors', () => {
  for (const c of vectors.switchOffRefusals) assert.equal(isSwitchOffTagRefusal(c.message), c.expected, c.message);
  for (const c of vectors.escrowShards) assert.equal(proposalEscrowShard(c.proposal), c.expected, c.name);
});

for (const c of vectors.nodeReads) {
  test(`node read vector: ${c.name}`, async () => {
    const nodes = c.answers.map((_, i) => `http://node${i + 1}.test`);
    const original = globalThis.fetch;
    const requests: Array<{node: number; body: unknown}> = [];
    globalThis.fetch = (async (url: string, init: {body: string; signal: AbortSignal}) => {
      const i = nodes.findIndex((n) => String(url).startsWith(n));
      requests.push({node: i + 1, body: JSON.parse(init.body)});
      const a = c.answers[i]!;
      if (a.kind === 'transport') throw new TypeError('fetch failed');
      if (a.kind === 'timeout') return new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(new Error('aborted'))));
      if (a.kind === 'raw') return new Response(a.text, {status: a.status});
      return new Response(JSON.stringify(a.body), {status: a.status});
    }) as unknown as typeof fetch;
    try {
      const out = await readStreamsFromNodes(nodes, c.ids, {timeoutMs: 20, quorum: c.quorum});
      assert.deepEqual(requests[0]!.body, c.expected.requestBody);
      if (c.expected.requests) assert.deepEqual(requests, c.expected.requests, `${c.name}: the requests, in order`);
      else for (const r of requests) assert.deepEqual(r.body, c.expected.requestBody, `${c.name}: every node gets the same body`);
      for (const id of c.ids) {
        const r = out.get(id)!;
        const want = c.expected.result[id]!;
        assert.equal(r.ok, want.ok, `${c.name}: ok for ${id}`);
        if (want.ok) assert.equal(canonicalJson(r.ok ? r.doc : undefined), canonicalJson(want.doc), `${c.name}: doc for ${id}`);
      }
    } finally {
      globalThis.fetch = original;
    }
  });
}

for (const c of vectors.builds) {
  test(`build vector: ${c.name}`, () => {
    if (c.expected.error) {
      assert.throws(
        () => buildMembershipTransfer(c.input as any),
        (e: unknown) => e instanceof VarnirError && e.code === c.expected.error,
      );
      return;
    }
    const b = buildMembershipTransfer(c.input as any);
    assert.equal(JSON.stringify(b.tx), JSON.stringify(c.expected.tx), 'the $tx bytes, key order included');
    assert.equal(canonicalJson(b.tx), c.expected.canonicalTx);
    assert.equal(b.shardId, c.expected.shardId);
    assert.deepEqual(b.quote, c.expected.quote);
    assert.equal(b.entryLabel, c.expected.entryLabel);
  });
}
