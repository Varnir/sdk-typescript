/**
 * send() validates the destination for the requested network BEFORE the
 * by-address lookup, the ledger or a signature (core-contract 5.2). Cases are
 * the shared vectors (addresses.json), generated from this package's own
 * validator; this test pins that the validator is wired in front of every
 * network call, and that a valid address still reaches the lookup.
 *
 * btc-testnet4 and the unchecked Solana networks are in the loop too: they
 * are not send chains yet, but validation runs before the chain is resolved,
 * so the refusal path is the one a caller would hit.
 */
import {readFileSync} from 'node:fs';
import {VarnirClient} from '../src/varnir-client';
import {isValidL1Address} from '../src/address';
import {VarnirError} from '../src/errors';

let failed = 0;
function check(behaviour: string, ok: boolean, detail?: string) {
  if (ok) console.log(`✔️  PASS  ${behaviour}`);
  else {
    failed++;
    console.error(`❌ FAIL  ${behaviour}${detail ? ` - ${detail}` : ''}`);
  }
}

const cases: Array<{network: string; address: string; ok: boolean; why: string}> = JSON.parse(
  readFileSync(new URL('../vectors/addresses.json', import.meta.url), 'utf8'),
).cases;

const own = VarnirClient.generateKey();
const identity = VarnirClient.computeIdentity(own.publicKeyHex);
const client = new VarnirClient({
  network: 'testnet',
  identity,
  privateKeyHex: own.privateKeyHex,
  endpoints: {gateways: ['http://g.invalid'], ledgerNodes: ['http://node.invalid']},
});

let fetches = 0;
let lookups = 0;
const original = globalThis.fetch;
globalThis.fetch = (async (url: string, init?: {body?: string}) => {
  fetches++;
  if (String(url).includes('/wallets/by-address/')) {
    lookups++;
    return {ok: false, status: 404, text: async () => '{"status":404}', json: async () => ({status: 404})};
  }
  if (init?.body !== undefined && String(init.body).includes('$tx')) {
    return {ok: true, status: 200, json: async () => ({$umid: 'umid-1', $summary: {total: 1, vote: 1, commit: 1}})};
  }
  const empty = JSON.stringify({tokens: {}});
  return {ok: true, status: 200, text: async () => empty, json: async () => JSON.parse(empty)};
}) as unknown as typeof fetch;

async function main() {
  check('the vectors are present', cases.length >= 30);
  for (const c of cases) {
    const label = `${c.network} ${JSON.stringify(c.address)} (${c.why})`;
    check(`validator: ${label}`, isValidL1Address(c.network, c.address) === c.ok);
  }

  for (const c of cases) {
    for (const settlement of ['auto', 'l1', 'ledger'] as const) {
      if (c.ok) continue;
      // An identity id is a legitimate ledger target under auto/ledger.
      if (/^[0-9a-f]{64}$/.test(c.address) && settlement !== 'l1') continue;
      fetches = 0;
      let error: unknown;
      try {
        await client.send({chain: c.network as never, to: c.address, amount: '1', settlement});
      } catch (e) {
        error = e;
      }
      check(
        `send(${settlement}) refuses ${c.network} ${JSON.stringify(c.address)} before any network call`,
        error instanceof VarnirError && error.code === 'VALIDATION' && fetches === 0,
        `${String(error)} fetches=${fetches}`,
      );
    }
  }

  // Named regressions: each input must stay refused (addresses.json `regressions`).
  const regressions: Array<{id: string; network: string; address: string; settlement: 'auto' | 'l1' | 'ledger'}> = JSON.parse(
    readFileSync(new URL('../vectors/addresses.json', import.meta.url), 'utf8'),
  ).regressions;
  check('the regression list is present', regressions.length >= 13);
  for (const r of regressions) {
    fetches = 0;
    let error: unknown;
    try {
      await client.send({chain: r.network as never, to: r.address, amount: '1', settlement: r.settlement});
    } catch (e) {
      error = e;
    }
    check(`${r.id}`, error instanceof VarnirError && error.code === 'VALIDATION' && fetches === 0, `${String(error)} fetches=${fetches}`);
  }
  {
    fetches = 0;
    let error: unknown;
    try {
      await client.send({chain: 'niles' as never, to: undefined as never, amount: '1', settlement: 'l1'});
    } catch (e) {
      error = e;
    }
    check('refuses_missing_destination', error instanceof VarnirError && error.code === 'VALIDATION' && fetches === 0, String(error));
  }

  // A valid address passes validation and reaches the Varnir-known lookup.
  lookups = 0;
  await client.send({chain: 'sep' as never, to: '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed', amount: '0.001'});
  check('a valid EVM address reaches the by-address lookup, then the L1 path', lookups === 1);
  lookups = 0;
  await client.send({chain: 'niles' as never, to: 'TLyqzVGLV1srkB7dToTAEqgDSfPtXRJZYH', amount: '1'});
  check('a valid Tron address reaches the by-address lookup', lookups === 1);
  lookups = 0;
  await client.send({chain: 'niles' as never, to: 'f'.repeat(64), amount: '1'}).catch(() => undefined);
  check('an identity id still settles on the ledger with no address lookup', lookups === 0);

  globalThis.fetch = original;
  if (failed) {
    console.error(`\n${failed} check(s) failed`);
    process.exit(1);
  }
}

main();
