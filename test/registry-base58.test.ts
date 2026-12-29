/**
 * A token address resolves against the live registry shape in every spelling a caller has, including a Tron base58
 * `T…` address, which the registry keys by its hex form without the 41 prefix.
 *
 * The fixture is a trimmed copy of the testnet registry stream as the nodes served it on 2026-11-27. A base58 address
 * is decoded only on a Tron network; a bad one, or a Tron address on another network, is a VALIDATION error before
 * the registry is read and before anything is signed.
 */
import {VarnirClient} from '../src/varnir-client';
import {VarnirError} from '../src/errors';

let failed = 0;
function check(behaviour: string, ok: boolean, detail?: string) {
  if (ok) console.log(`✔️  PASS  ${behaviour}`);
  else {
    failed++;
    console.error(`❌ FAIL  ${behaviour}${detail ? ` - ${detail}` : ''}`);
  }
}

const NILE_USDT = '9b28202c90af764ffa36279857a6d7cd928bb06c';
const NILE_USDT_BASE58 = 'TQ7bomqSmsETUNA38cy6knZUAbLfHQUWsL';
const TBNB_USDT = '4ea636f3ba863577dcced852b749f618951f2cca';
// A 40-hex EVM address that happens to start 41: it must never lose those two characters.
const AMOY_USDC = '41e94eb019c0762f9bfcf9fb1e58725bfb0e7582';
const RECIPIENT = 'f'.repeat(64);

/** The testnet registry stream as the nodes served it on 2026-11-27, trimmed to three networks. */
const LIVE_REGISTRY = {
  tokens: {
    TBNB: {[TBNB_USDT]: {
      addedAt: '2026-09-26T22:58:59.611Z', addedBy: '9f'.repeat(32), chargeable: true,
      decimals: 18, enabled: true, symbol: 'USDT'}},
    'TRX-NILE': {[NILE_USDT]: {
      addedAt: '2026-09-05T10:48:46.998Z', addedBy: '7d'.repeat(32), chargeable: true,
      decimals: 6, enabled: true, symbol: 'USDT'}},
    'POLYGON-AMOY': {[AMOY_USDC]: {
      addedAt: '2026-10-01T09:12:00.000Z', addedBy: '7d'.repeat(32), chargeable: true,
      decimals: 6, enabled: true, symbol: 'USDC'}},
  },
};

/** Captures what is posted to the ledger and counts registry reads, answering them with the live document. */
function capture(): {sent: any[]; reads: () => number; restore: () => void} {
  const sent: any[] = [];
  let reads = 0;
  const original = globalThis.fetch;
  globalThis.fetch = (async (_url: string, init?: {body?: string}) => {
    if (init?.body === undefined || !String(init.body).includes('$tx')) {
      reads++;
      const registry = JSON.stringify(LIVE_REGISTRY);
      return {ok: true, status: 200, text: async () => registry, json: async () => JSON.parse(registry)};
    }
    sent.push(JSON.parse(String(init.body)));
    return {ok: true, status: 200, json: async () => ({$umid: 'umid-' + sent.length, $summary: {total: 1, vote: 1, commit: 1}})};
  }) as unknown as typeof globalThis.fetch;
  return {sent, reads: () => reads, restore: () => { globalThis.fetch = original; }};
}

const own = VarnirClient.generateKey();
const client = new VarnirClient({
  network: 'testnet',
  identity: VarnirClient.computeIdentity(own.publicKeyHex),
  privateKeyHex: own.privateKeyHex,
  endpoints: {gateways: ['http://g.invalid'], tokenRegistryStream: 'r'.repeat(64)},
});

async function transfer(chain: string, token: string) {
  const cap = capture();
  try {
    await client.transferOnLedger({to: RECIPIENT, chain: chain as never, token, amount: '1'});
    const owner = cap.sent[0]?.$tx?.$i?.owner;
    return {token: owner?.token as string | undefined, amount: owner?.amount as string | undefined, error: null, sent: cap.sent.length, reads: cap.reads()};
  } catch (error) {
    return {token: undefined, amount: undefined, error: error as Error, sent: cap.sent.length, reads: cap.reads()};
  } finally {
    cap.restore();
  }
}

function validation(error: Error | null, text: string): boolean {
  return error instanceof VarnirError && error.code === 'VALIDATION' && error.message.includes(text);
}

(async () => {
  for (const spelling of [NILE_USDT, '0X' + NILE_USDT.toUpperCase(), '41' + NILE_USDT, NILE_USDT_BASE58]) {
    const r = await transfer('niles', spelling);
    check(`niles: ${spelling} resolves to the registry's hex key`, r.token === NILE_USDT, r.error?.message ?? r.token);
    check(`niles: ${spelling} is scaled by the registry's 6 decimals`, r.amount === '1000000', r.amount);
  }

  const tbnb = await transfer('tbnb', TBNB_USDT);
  check('tbnb: the hex address resolves with 18 decimals', tbnb.token === TBNB_USDT && tbnb.amount === '1' + '0'.repeat(18),
    tbnb.error?.message ?? `${tbnb.token} ${tbnb.amount}`);

  for (const spelling of ['0x' + AMOY_USDC, AMOY_USDC]) {
    const r = await transfer('polygon-amoy', spelling);
    check(`polygon-amoy: ${spelling} keeps its leading 41`, r.token === AMOY_USDC, r.error?.message ?? r.token);
  }

  // This SDK takes a contract address, not a ticker: a symbol matches no registry key and is refused as before.
  const symbol = await transfer('niles', 'USDT');
  check('a symbol is refused as not in the registry', validation(symbol.error, 'not in the token registry'), symbol.error?.message);
  check('and nothing is sent for it', symbol.sent === 0);

  const refusals: [string, string, string, string][] = [
    ['niles', 'TQ7bomqSmsETUNA38cy6knZUAbLfHQUWsM', 'not a valid Tron address', 'a bad checksum'],
    ['niles', 'ToTCnt8jV3hLHoJ8A3JREuqFo6bbvvn4sF', 'not a valid Tron address', 'a wrong version byte'],
    ['niles', NILE_USDT_BASE58.slice(0, -1), 'not a valid Tron address', 'a wrong length'],
    ['tbnb', 'TH94ppRvVP2PobHDUrxB3xiLMMptKCbCd8', 'a Tron address is not a token on tbnb', 'a Tron address on an EVM network'],
  ];
  for (const [chain, token, message, what] of refusals) {
    const r = await transfer(chain, token);
    check(`${chain}: ${what} is a VALIDATION error`, validation(r.error, message), r.error?.message ?? `resolved to ${r.token}`);
    check(`${chain}: ${what} sends nothing`, r.sent === 0, `${r.sent} sent`);
    check(`${chain}: ${what} is refused before the registry is read`, r.reads === 0, `${r.reads} reads`);
  }

  // send on L1, a swap leg (resolveAssetLeg) and marketOrder's want side apply the same rule.
  const TRON_TO = 'TLyqzVGLV1srkB7dToTAEqgDSfPtXRJZYH';
  const EVM_TO = '0x' + 'ab'.repeat(20);
  const TRON_ON_TBNB = 'TH94ppRvVP2PobHDUrxB3xiLMMptKCbCd8';
  async function run(call: () => Promise<unknown>) {
    const cap = capture();
    try {
      return {value: await call(), error: null as Error | null, sent: cap.sent, reads: cap.reads()};
    } catch (error) {
      return {value: undefined, error: error as Error, sent: cap.sent, reads: cap.reads()};
    } finally {
      cap.restore();
    }
  }
  const sendL1 = (chain: string, to: string, token: string) =>
    run(() => client.send({chain: chain as never, to, token, amount: '1', settlement: 'l1'}));
  const swap = (chain: string, token: string) =>
    run(() => client.buildSwap({
      maker: {identity: 'e'.repeat(64), chain: chain as never, token, amount: '1'},
      taker: {identity: 'd'.repeat(64), chain: chain as never, amount: '1'},
    }));
  const market = (network: string, token: string) =>
    // The give leg is a token, so it reads the registry: the want side must be refused first.
    run(() => client.marketOrder({give: {chain: 'niles' as never, token: NILE_USDT, amount: '1'}, wantAsset: {network, token}}));

  {
    const r = await sendL1('niles', TRON_TO, NILE_USDT_BASE58);
    const owner = r.sent[0]?.$tx?.$i?.owner;
    check('send on L1: a base58 token resolves to the registry hex key', owner?.token === NILE_USDT,
      r.error?.message ?? JSON.stringify(r.sent[0]?.$tx?.$i));
    check('send on L1: it is scaled by the registry decimals', owner?.amount === '1000000', owner?.amount);
    const bad = await sendL1('tbnb', EVM_TO, TRON_ON_TBNB);
    check('send on L1: a Tron address on tbnb is a VALIDATION error',
      validation(bad.error, 'a Tron address is not a token on tbnb'), bad.error?.message);
    check('send on L1: nothing is read or sent for it', bad.sent.length === 0 && bad.reads === 0, `${bad.sent.length} sent, ${bad.reads} reads`);
  }
  {
    const r = await swap('niles', NILE_USDT_BASE58);
    const maker = (r.value as {$tx?: {$i?: {maker?: {token?: string; amount?: string}}}} | undefined)?.$tx?.$i?.maker;
    check('a swap leg: a base58 token resolves to the registry hex key', maker?.token === NILE_USDT, r.error?.message ?? maker?.token);
    check('a swap leg: it is scaled by the registry decimals', maker?.amount === '1000000', maker?.amount);
    const bad = await swap('tbnb', TRON_ON_TBNB);
    check('a swap leg: a Tron address on tbnb is a VALIDATION error',
      validation(bad.error, 'a Tron address is not a token on tbnb'), bad.error?.message);
    check('a swap leg: nothing is read for it', bad.reads === 0, `${bad.reads} reads`);
  }
  {
    // The book stub holds no orders, so a resolved want side ends in "no crossing liquidity", naming its key.
    const r = await market('TRX-NILE', NILE_USDT_BASE58);
    check('marketOrder: a base58 want token resolves to the registry hex key',
      !!r.error?.message.includes(`TRX-NILE/${NILE_USDT}`), r.error?.message);
    const bad = await market('tbnb', TRON_ON_TBNB);
    check('marketOrder: a Tron want token on tbnb is a VALIDATION error',
      validation(bad.error, 'a Tron address is not a token on tbnb'), bad.error?.message);
    check('marketOrder: it is refused before any read', bad.reads === 0 && bad.sent.length === 0, `${bad.reads} reads`);
  }

  // getToken applies the same rule.
  {
    const cap = capture();
    try {
      check('getToken finds a Tron token by base58', (await client.getToken('TRX-NILE', NILE_USDT_BASE58))?.address === NILE_USDT);
      let error: Error | null = null;
      try {
        await client.getToken('TRX-NILE', 'TQ7bomqSmsETUNA38cy6knZUAbLfHQUWsM');
      } catch (e) {
        error = e as Error;
      }
      check('getToken refuses a bad checksum', validation(error, 'not a valid Tron address'), error?.message);
    } finally {
      cap.restore();
    }
  }

  if (failed > 0) {
    console.error(`\n${failed} registry-base58 check(s) failed`);
    process.exit(1);
  }
  console.log('\nAll registry-base58 checks passed');
})();
