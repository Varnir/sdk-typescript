/**
 * Gateway failover when claiming a pregenerated wallet.
 *
 * Plain assertions run by tsx, same shape as the other tests here.
 *
 * The case that matters is the middle one. Each gateway serves pool claims
 * from its own watchlist and those drift apart in practice - gate1 sat on
 * zero locally while gates 2, 3 and 4 each held four - and an empty gateway
 * answers 200 with an error body rather than failing transport, so
 * gatewayGet's own failover never fires. "No wallet here" is a node-local
 * answer, not a network-wide one, which is what makes trying the next
 * gateway correct rather than merely hopeful.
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

const GATEWAYS = ['http://g1.invalid', 'http://g2.invalid', 'http://g3.invalid'];

function clientWith(handler: (url: string) => unknown) {
  const client = new VarnirClient({
    network: 'testnet',
    identity: 'a'.repeat(64),
    privateKeyHex: '1'.repeat(64),
    endpoints: {gateways: GATEWAYS, ledgerNodes: ['http://node.invalid']},
  });
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const body = handler(String(input));
    if (body === undefined) throw new Error('unreachable');
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: {'content-type': 'application/json'},
    });
  }) as typeof fetch;
  return client;
}

async function main() {
  const original = globalThis.fetch;
  const asked: string[] = [];

  try {
    // A gateway with stock answers first time.
    let client = clientWith((url) => {
      asked.push(url);
      return {id: 'wallet-1', address: 'TAAA', key_method: 'standard'};
    });
    let claim = await (client as never as {
      claimFromAnyGateway: (c: string, s: string, k: string) => Promise<{id: string}>;
    }).claimFromAnyGateway('niles', 'trx', 'standard');
    check('claims from the first gateway that has stock', claim.id === 'wallet-1');
    check('does not ask a second gateway once one answers', asked.length === 1, `asked ${asked.length}`);

    // THE CASE THIS EXISTS FOR: an empty gateway replies 200 with an error
    // body, which is not a transport failure and so never triggers failover
    // on its own.
    asked.length = 0;
    client = clientWith((url) => {
      asked.push(url);
      if (url.includes('g1.invalid') || url.includes('g2.invalid')) {
        return {error: 'No unassigned wallet available for that network/symbol/key method.'};
      }
      return {id: 'wallet-3', address: 'TCCC', key_method: 'standard'};
    });
    claim = await (client as never as {
      claimFromAnyGateway: (c: string, s: string, k: string) => Promise<{id: string}>;
    }).claimFromAnyGateway('niles', 'trx', 'standard');
    check('moves past gateways that answer 200 with an empty-pool error', claim.id === 'wallet-3');
    check('tries every gateway until one has stock', asked.length === 3, `asked ${asked.length}`);

    // Every gateway empty is a real failure, and the message should say so
    // rather than surfacing the last gateway's raw sentence alone.
    client = clientWith(() => ({error: 'No unassigned wallet available for that network/symbol/key method.'}));
    let threw = '';
    try {
      await (client as never as {
        claimFromAnyGateway: (c: string, s: string, k: string) => Promise<unknown>;
      }).claimFromAnyGateway('niles', 'trx', 'standard');
    } catch (error) {
      threw = error instanceof Error ? error.message : String(error);
    }
    check('fails when no gateway has stock', threw.length > 0);
    check('names how many were tried', threw.includes('3 gateways'), threw);

    // A malformed answer is not a wallet.
    client = clientWith(() => ({id: 'wallet-x'}));
    threw = '';
    try {
      await (client as never as {
        claimFromAnyGateway: (c: string, s: string, k: string) => Promise<unknown>;
      }).claimFromAnyGateway('niles', 'trx', 'standard');
    } catch (error) {
      threw = error instanceof Error ? error.message : String(error);
    }
    check('rejects a claim missing an address rather than returning half a wallet', threw.length > 0);
  } finally {
    globalThis.fetch = original;
  }

  if (failed > 0) {
    console.error(`\n${failed} pool-claim check(s) failed`);
    process.exit(1);
  }
  console.log('\nAll pool-claim checks passed');
}

void main();
