/**
 * Reading the token registry, and the address normalisation the whole scheme
 * rests on.
 *
 * The address is not just an identifier here - it is the key an L2 balance is
 * stored under and the key the deposit detector looks up. If the SDK and
 * minigate ever normalise differently, a deposit misses its entry and is
 * dropped in silence, which is why the spellings below are tested explicitly
 * rather than assumed.
 */
import {VarnirClient, normaliseTokenAddress} from '../src/varnir-client';

let failed = 0;
function check(behaviour: string, ok: boolean, detail?: string) {
  if (ok) console.log(`✔️  PASS  ${behaviour}`);
  else {
    failed++;
    console.error(`❌ FAIL  ${behaviour}${detail ? ` - ${detail}` : ''}`);
  }
}

const SEP = '4ea636f3ba863577dcced852b749f618951f2cca';
const NILE = '9b28202c90af764ffa36279857a6d7cd928bb06c';

const REGISTRY = {
  tokens: {
    SEP: {[SEP]: {symbol: 'USDT', decimals: 6, chargeable: true, enabled: true}},
    'TRX-NILE': {
      [NILE]: {symbol: 'USDT', decimals: 6, chargeable: true, enabled: true},
      deadbeefdeadbeefdeadbeefdeadbeefdeadbeef01: {symbol: 'OLD', decimals: 18, enabled: false},
      // Written before `enabled` existed. Absent must mean live, or deposits
      // already arriving would stop being credited.
      cafecafecafecafecafecafecafecafecafecafe02: {symbol: 'LEGACY', decimals: 8},
    },
  },
};

function client(doc: unknown = REGISTRY) {
  globalThis.fetch = (async () =>
    new Response(JSON.stringify(doc), {
      status: 200,
      headers: {'content-type': 'application/json'},
    })) as typeof fetch;
  return new VarnirClient({
    network: 'testnet',
    identity: 'a'.repeat(64),
    // The registry is network state, not identity state, so this read needs
    // no signature - but VarnirClient is identity-scoped and wants a key at
    // construction, which any real caller already has.
    privateKeyHex: '1'.repeat(64),
    endpoints: {gateways: ['http://g.invalid'], tokenRegistryStream: 'r'.repeat(64)},
  });
}


/**
 * Serves two different streams by url, which the balance path needs: it reads
 * the identity document and then the registry. The single-document stub above
 * cannot express that.
 */
function balanceClient(identityDoc: unknown, registryDoc?: unknown) {
  const registryStream = 'r'.repeat(64);
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes(registryStream)) {
      if (registryDoc === undefined) {
        return new Response('nope', {status: 500});
      }
      return new Response(JSON.stringify(registryDoc), {
        status: 200,
        headers: {'content-type': 'application/json'},
      });
    }
    return new Response(JSON.stringify(identityDoc), {
      status: 200,
      headers: {'content-type': 'application/json'},
    });
  }) as typeof fetch;
  return new VarnirClient({
    network: 'testnet',
    identity: 'a'.repeat(64),
    privateKeyHex: '1'.repeat(64),
    endpoints: {gateways: ['http://g.invalid'], tokenRegistryStream: registryStream},
  });
}

/**
 * getBalances had the same defect the web wallet did, from the same cause: a
 * fifth symbol-keyed decimals table. Against address-keyed partitions it
 * matched nothing, so every token balance came back with the 40-character
 * contract address as its `symbol` and a null `amount` - the SDK, which is
 * the primary integration surface, could not report a token balance at all.
 */
async function balanceChecks() {
  const withUsdt = {
    layer2: {SEP: {[SEP]: {balance: '12500000'}, '#native': {balance: '1000000000000000000'}}},
  };

  const balances = await balanceClient(withUsdt, REGISTRY).getBalances();
  const usdt = balances.find((b) => b.token === SEP);
  check('a token balance is returned at all', !!usdt, JSON.stringify(balances));
  check('its ticker comes from the registry', usdt?.symbol === 'USDT', usdt?.symbol);
  check('its decimals come from the registry', usdt?.decimals === 6, `${usdt?.decimals}`);
  check('its amount is scaled by those decimals', usdt?.amount === '12.5', `${usdt?.amount}`);
  // `token` is the address, not the ticker: two tokens on one network may
  // legitimately share a symbol, so the address is what a caller matches on.
  check('token is the contract address, not the ticker', usdt?.token === SEP, `${usdt?.token}`);

  const native = balances.find((b) => b.token === null);
  check('a native balance still uses the chain scale', native?.amount === '1', `${native?.amount}`);
  check('and reports those decimals too', native?.decimals === 18, `${native?.decimals}`);

  const unknown = await balanceClient({layer2: {SEP: {['d'.repeat(40)]: {balance: '999'}}}}, REGISTRY).getBalances();
  // Raw is always exact; only the scale is unknown, and saying so with null
  // beats inventing a decimal point.
  check('an undescribed token keeps its exact raw amount', unknown[0]?.raw === '999');
  check('and reports no amount rather than a guessed one', unknown[0]?.amount === null, `${unknown[0]?.amount}`);
  check('and no decimals', unknown[0]?.decimals === null, `${unknown[0]?.decimals}`);

  const noRegistry = await balanceClient(withUsdt).getBalances();
  check('an unreadable registry does not fail the balances themselves',
    noRegistry.length === 2, `${noRegistry.length}`);
  check('the raw amount survives an unreadable registry',
    noRegistry.find((b) => b.token === SEP)?.raw === '12500000');

  // Balances recorded before the key changed still read correctly.
  const legacy = await balanceClient({layer2: {SEP: {USDT: {balance: '12500000'}}}}, REGISTRY).getBalances();
  check('a symbol-keyed balance from before address keys still scales',
    legacy[0]?.amount === '12.5', `${legacy[0]?.amount}`);
}

async function main() {
  const original = globalThis.fetch;
  try {
    // --- normalisation, in every spelling chain data actually produces ----
    check('strips an 0x prefix', normaliseTokenAddress('0x' + SEP) === SEP);
    check('lowercases', normaliseTokenAddress(SEP.toUpperCase()) === SEP);
    check('strips a Tron 41 prefix', normaliseTokenAddress('41' + NILE) === NILE);
    check('leaves an already-normal address alone', normaliseTokenAddress(SEP) === SEP);
    check('trims surrounding whitespace', normaliseTokenAddress(`  ${SEP} `) === SEP);
    // 41 is only a prefix on a full-length Tron address; an EVM address that
    // happens to start 41 must survive intact or it silently becomes another
    // token entirely.
    const evm41 = '41' + 'b'.repeat(38);
    check('does not strip 41 from an address that merely starts with it',
      normaliseTokenAddress(evm41) === evm41, normaliseTokenAddress(evm41));

    // --- listTokens -------------------------------------------------------
    const tokens = await client().listTokens();
    check('lists every entry across networks', tokens.length === 4, `${tokens.length}`);
    const sep = tokens.find((t) => t.network === 'SEP');
    check('carries the address as given', sep?.address === SEP);
    check('carries decimals', sep?.decimals === 6);
    check('carries chargeable', sep?.chargeable === true);

    const legacy = tokens.find((t) => t.symbol === 'LEGACY');
    check('treats a missing enabled flag as enabled', legacy?.enabled === true);
    check('does not invent chargeable when absent', legacy?.chargeable === false);
    const disabled = tokens.find((t) => t.symbol === 'OLD');
    check('reports a disabled token as disabled', disabled?.enabled === false);
    check('still returns disabled tokens', !!disabled,
      'they hold balances that must stay readable');

    // --- getToken ---------------------------------------------------------
    check('finds a token by exact address', (await client().getToken('SEP', SEP))?.symbol === 'USDT');
    check('finds it with an 0x prefix', (await client().getToken('SEP', '0x' + SEP))?.symbol === 'USDT');
    check('finds it despite case', (await client().getToken('SEP', SEP.toUpperCase()))?.symbol === 'USDT');
    check('matches the network case-insensitively',
      (await client().getToken('sep', SEP))?.symbol === 'USDT');
    check('does not cross networks',
      (await client().getToken('TRX-NILE', SEP)) === null,
      'the same address on another network is a different token');
    check('returns null for an unknown token',
      (await client().getToken('SEP', 'f'.repeat(40))) === null);

    // --- an empty or unconfigured registry --------------------------------
    check('an empty registry lists nothing', (await client({tokens: {}}).listTokens()).length === 0);
    check('a registry with no tokens key lists nothing', (await client({}).listTokens()).length === 0);

    const unset = new VarnirClient({
      network: 'testnet', identity: 'a'.repeat(64), privateKeyHex: '1'.repeat(64),
      endpoints: {gateways: ['http://g.invalid'], tokenRegistryStream: undefined},
    });
    let message = '';
    try {
      await unset.listTokens();
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    check('an unconfigured registry says what to set',
      message.includes('endpoints.tokenRegistryStream'), message);

    // --- getBalances ------------------------------------------------------
    await balanceChecks();
  } finally {
    globalThis.fetch = original;
  }

  if (failed > 0) {
    console.error(`\n${failed} token-registry check(s) failed`);
    process.exit(1);
  }
  console.log('\nAll token-registry checks passed');
}

void main();
