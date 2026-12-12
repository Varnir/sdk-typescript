/**
 * The unified `addKey`: offledger role, `type` as a consistency assertion,
 * and `scopes`/`policy` folded into `restrictions` for any role.
 *
 * These assert the transaction shape, same reasoning as add-key.test.ts:
 * Varnir.Keys reads `$i.owner` and decides authority from it, so a wrong
 * field here hands out the wrong authority silently rather than throwing.
 */
import {VarnirClient} from '../src/varnir-client';

let failed = 0;
function check(behaviour: string, ok: boolean, detail?: string) {
  if (ok) {
    console.log(`✔️  PASS  ${behaviour}`);
  } else {
    failed++;
    console.error(`❌ FAIL  ${behaviour}${detail ? ` - ${detail}` : ''}`);
  }
}

const IDENTITY = 'a'.repeat(64);
const KEYS_CONTRACT = 'c'.repeat(64);
let sent: {$tx: {$contract: string; $i: {owner: Record<string, unknown>}}; $sigs: Record<string, string>};

function client() {
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    sent = JSON.parse(String(init?.body));
    return new Response(
      JSON.stringify({$umid: 'u', $summary: {total: 4, vote: 4, commit: 1}, $streams: {new: [], updated: []}}),
      {status: 200, headers: {'content-type': 'application/json'}},
    );
  }) as typeof fetch;
  return new VarnirClient({
    network: 'testnet',
    identity: IDENTITY,
    privateKeyHex: '1'.repeat(64),
    endpoints: {ledgerNodes: ['http://node.invalid'], contracts: {keys: KEYS_CONTRACT}},
  });
}

async function main() {
  const original = globalThis.fetch;
  try {
    // offledger, scopes only
    await client().addKey({publicKeyHex: 'bb', role: 'offledger', scopes: ['invoices:create']});
    check('offledger sets the offledger flag', sent.$tx.$i.owner.offledger === true);
    check('offledger carries scopes', JSON.stringify(sent.$tx.$i.owner.scopes) === '["invoices:create"]');
    check(
      'offledger scopes-only sets no policy',
      typeof sent.$tx.$i.owner.restrictions === 'object' &&
        sent.$tx.$i.owner.restrictions !== null &&
        (sent.$tx.$i.owner.restrictions as any).policy === undefined,
    );
    check(
      'offledger is never treasury/read',
      sent.$tx.$i.owner.treasury === undefined && sent.$tx.$i.owner.read === undefined,
    );

    // signing key with a policy
    const policy = {version: 1, coSignOver: '-1', rules: {'TRX-NILE:#native': {perTxMax: '100'}}};
    await client().addKey({publicKeyHex: 'bb', role: 'proposer', policy: policy as any});
    check(
      'a proposer with a policy carries restrictions.policy',
      JSON.stringify((sent.$tx.$i.owner.restrictions as any).policy) === JSON.stringify(policy),
    );
    check('restrictions is version 1', (sent.$tx.$i.owner.restrictions as any).version === 1);

    // dual with scopes + policy together
    await client().addKey({publicKeyHex: 'bb', role: 'dual', scopes: ['payments:send'], policy: policy as any});
    check('dual still arms approval', sent.$tx.$i.owner.treasury === '0');
    check(
      'dual carries both scopes and policy in restrictions',
      JSON.stringify((sent.$tx.$i.owner.restrictions as any).scopes) === '["payments:send"]' &&
        (sent.$tx.$i.owner.restrictions as any).policy !== undefined,
    );

    // type assertion mismatch -> VALIDATION
    let code = '';
    try {
      await client().addKey({publicKeyHex: 'bb', role: 'proposer', type: 'falcon-512'});
    } catch (e: any) {
      code = e.code;
    }
    check('a type that disagrees with the public key is refused', code === 'VALIDATION', code);

    // periodCap without windowMs -> VALIDATION. The contract stores
    // restrictions verbatim, so this would be written on-ledger as a rolling
    // cap with no window and never rate-limit anything.
    let capCode = '';
    let capMessage = '';
    try {
      await client().addKey({
        publicKeyHex: 'bb',
        role: 'proposer',
        policy: {version: 1, rules: {'SEP:#native': {periodCap: '1000000'}}} as any,
      });
    } catch (e: any) {
      capCode = e.code;
      capMessage = String(e.message);
    }
    check('periodCap without windowMs is refused', capCode === 'VALIDATION', capCode);
    check('the refusal names the offending asset rule', capMessage.includes('SEP:#native'), capMessage);

    // ...and the same rule WITH a window still goes through.
    await client().addKey({
      publicKeyHex: 'bb',
      role: 'proposer',
      policy: {version: 1, rules: {'SEP:#native': {periodCap: '1000000', windowMs: 86_400_000}}} as any,
    });
    check(
      'periodCap with windowMs is accepted',
      (sent.$tx.$i.owner.restrictions as any).policy.rules['SEP:#native'].windowMs === 86_400_000,
    );

    // perTxMax alone needs no window - it is a per-transaction ceiling.
    await client().addKey({
      publicKeyHex: 'bb',
      role: 'proposer',
      policy: {version: 1, rules: {'SEP:#native': {perTxMax: '5'}}} as any,
    });
    check(
      'perTxMax without windowMs is untouched',
      (sent.$tx.$i.owner.restrictions as any).policy.rules['SEP:#native'].perTxMax === '5',
    );
  } finally {
    globalThis.fetch = original;
  }

  if (failed > 0) {
    console.error(`\n${failed} unified-add-key check(s) failed`);
    process.exit(1);
  }
  console.log('\nAll unified-add-key checks passed');
}

void main();
