/**
 * createScannerInvoice({newWallets}): one fresh wallet per distinct chain, all
 * assigned in ONE AssignOwner transaction before the invoice and sent as its
 * walletIds, returned on the result; a "Key already assigned" clash is
 * retried with fresh claims; the request is refused before any wallet is
 * claimed when it can't succeed.
 */
import {execFileSync} from 'node:child_process';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {VarnirClient, VarnirError, type CreateInvoiceNewWallets} from '../src/index';
import type {VarnirChainInput} from '../src/networks';

let failed = 0;
function check(behaviour: string, ok: boolean, detail?: string) {
  if (ok) console.log(`✔️  PASS  ${behaviour}`);
  else {
    failed++;
    console.error(`❌ FAIL  ${behaviour}${detail ? ` - ${detail}` : ''}`);
  }
}

async function caught(fn: () => Promise<unknown>): Promise<unknown> {
  try {
    await fn();
    return null;
  } catch (error) {
    return error;
  }
}

async function main() {
  const own = VarnirClient.generateKey('secp256k1');
  const identity = VarnirClient.computeIdentity(own.publicKeyHex);
  const client = new VarnirClient({network: 'testnet', identity, privateKeyHex: own.privateKeyHex});

  // Each pool claim hands out a fresh wallet, as the gateway's lease does.
  const created: Array<{chain: VarnirChainInput; keyMethod?: string}> = [];
  const stub = client as unknown as {claimFromAnyGateway: unknown; waitForWalletIndex: unknown};
  stub.claimFromAnyGateway = async (chain: VarnirChainInput, _poolSymbol: string, keyMethod: string) => {
    created.push({chain, keyMethod});
    const n = created.length;
    return {id: `new-${n}`, address: `addr-${n}`, key_method: keyMethod};
  };
  stub.waitForWalletIndex = async () => undefined;

  // Ledger POSTs get the next queued answer (committed by default); the
  // invoice POST is recorded.
  const assigns: Array<{$o: Record<string, {$stream: string; invoice?: {asset: string}}>}> = [];
  const ledgerAnswers: unknown[] = [];
  let sentBody: Record<string, unknown> | null = null;
  const original = globalThis.fetch;
  globalThis.fetch = (async (url: string, init: {body: string}) => {
    if (String(url).includes('/api/invoices')) {
      sentBody = JSON.parse(init.body);
      return {ok: true, status: 200, json: async () => ({id: 'inv-1', url: '/pay/inv-1'})};
    }
    assigns.push(JSON.parse(init.body).$tx);
    const answer = ledgerAnswers.shift() ?? {$summary: {commit: 1}, $responses: [{}]};
    return {ok: true, status: 200, json: async () => answer};
  }) as unknown as typeof fetch;

  {
    const invoice = await client.createScannerInvoice({
      newWallets: {chains: ['sep', 'niles', 'sep'], keyMethod: 'standard'},
      name: 'x',
      amount: '100',
      currency: 'USDT',
    });
    check('one wallet per distinct chain', created.length === 2 && created[0]!.chain === 'sep' && created[1]!.chain === 'niles', JSON.stringify(created));
    check('the key type is passed through', created.every((c) => c.keyMethod === 'standard'));
    check('the new wallets are the invoice walletIds', JSON.stringify((sentBody as {walletIds?: unknown} | null)?.walletIds) === JSON.stringify(['new-1', 'new-2']));
    check('the body marks the wallets as new', (sentBody as {newWallets?: unknown} | null)?.newWallets === true);
    check('the result carries the new wallets', invoice.wallets?.length === 2 && invoice.wallets[0]!.address === 'addr-1');
    check('the result still carries the pay page', invoice.url.endsWith('/pay/inv-1'));
    check('both wallets are assigned in one transaction', assigns.length === 1 &&
      JSON.stringify(Object.values(assigns[0]!.$o).map((o) => o.$stream)) === JSON.stringify(['new-1', 'new-2']), JSON.stringify(assigns));
    check('createScannerInvoice({newWallets}) sends invoice:{asset} per wallet (a USDT invoice: token)',
      Object.values(assigns[0]!.$o).every((o) => JSON.stringify(o.invoice) === JSON.stringify({asset: 'token'})), JSON.stringify(assigns));
  }

  {
    assigns.length = 0;
    await client.createScannerInvoice({newWallets: {chains: ['niles']}, name: 'x', amount: '5'});
    check('createScannerInvoice({newWallets}) sends invoice:{asset} per wallet (a native invoice: native)',
      JSON.stringify(assigns[0]!.$o.wallet!.invoice) === JSON.stringify({asset: 'native'}), JSON.stringify(assigns));
  }

  {
    // The wallets are assigned (committed) but never reach the index: the same call again would claim others.
    delete (client as unknown as Record<string, unknown>).waitForWalletIndex;
    const clients = VarnirClient as unknown as {walletIndexTimeoutMs: number};
    const timeout = clients.walletIndexTimeoutMs;
    clients.walletIndexTimeoutMs = 1;
    const listWallets = client.listWallets;
    client.listWallets = async () => [];
    for (const [name, run] of [
      ['createWallet', () => client.createWallet('niles', {indexTimeoutMs: 1})],
      ['createScannerInvoice', () => client.createScannerInvoice({newWallets: {chains: ['sep', 'niles']}, name: 'x', amount: '5', currency: 'USDT'})],
    ] as const) {
      created.length = 0;
      const error = (await caught(run)) as VarnirError;
      check(`${name}: an index timeout after the wallets were assigned is not retryable and names the wallet`,
        error instanceof VarnirError && error.code === 'NODE_UNREACHABLE' && error.retryable === false && error.walletId === 'new-1' &&
          created.every((_, i) => error.message.includes(`new-${i + 1}`)), String(error));
    }
    clients.walletIndexTimeoutMs = timeout;
    stub.waitForWalletIndex = async () => undefined;
    {
      // The invoice request itself is lost after the wallet was assigned.
      created.length = 0;
      const answering = globalThis.fetch;
      globalThis.fetch = (async (url: string, init: {body: string}) => {
        if (String(url).includes('/api/invoices')) throw new TypeError('fetch failed');
        return answering(url, init as RequestInit);
      }) as unknown as typeof fetch;
      const error = (await caught(() => client.createScannerInvoice({newWallets: {chains: ['niles']}, name: 'x', amount: '5'}))) as VarnirError;
      globalThis.fetch = answering;
      check('createScannerInvoice: a lost invoice request is not retryable and names the wallet it assigned',
        error instanceof VarnirError && error.code === 'NODE_UNREACHABLE' && error.retryable === false && error.walletId === 'new-1', String(error));
    }
    {
      // The scanner took it but its answer has no invoice.
      created.length = 0;
      const answering = globalThis.fetch;
      globalThis.fetch = (async (url: string, init: RequestInit) =>
        String(url).includes('/api/invoices') ? new Response('{}') : answering(url, init)) as unknown as typeof fetch;
      const error = (await caught(() => client.createScannerInvoice({newWallets: {chains: ['niles']}, name: 'x', amount: '5'}))) as VarnirError;
      globalThis.fetch = answering;
      check('createScannerInvoice: an answer with no invoice in it names the wallet it assigned',
        error instanceof VarnirError && error.retryable === false && error.walletId === 'new-1', String(error));
    }
    client.listWallets = listWallets;
    created.length = 0;
  }

  {
    created.length = 0;
    assigns.length = 0;
    // As a JavaScript caller would: the type itself refuses 'mpc-tss' (test/types).
    const newWallets = {chains: ['niles'], keyMethod: 'mpc-tss'} as unknown as CreateInvoiceNewWallets;
    const error = await caught(() => client.createScannerInvoice({newWallets, name: 'x', amount: '6'}));
    check('an Advanced invoice wallet is refused before any wallet is claimed',
      error instanceof Error && /Standard/.test((error as Error).message) && created.length === 0 && assigns.length === 0);
  }

  {
    created.length = 0;
    assigns.length = 0;
    ledgerAnswers.push({$summary: {commit: 0, errors: ['Vote Failure - "Key already assigned"']}});
    const invoice = await client.createScannerInvoice({newWallets: {chains: ['niles']}, name: 'x', amount: '2'});
    check('a "Key already assigned" clash is retried with a fresh claim',
      assigns.length === 2 && assigns[1]!.$o.wallet!.$stream === 'new-2' && invoice.wallets?.[0]!.id === 'new-2', JSON.stringify(assigns));
  }

  {
    created.length = 0;
    assigns.length = 0;
    for (let i = 0; i < 3; i++) ledgerAnswers.push({$summary: {commit: 0, errors: ['Vote Failure - "Key already assigned"']}});
    const error = await caught(() => client.createScannerInvoice({newWallets: {chains: ['niles']}, name: 'x', amount: '3'}));
    check('the clash gives up after three attempts', error instanceof Error && assigns.length === 3 && /already assigned/.test((error as Error).message));
  }

  {
    assigns.length = 0;
    ledgerAnswers.push({$summary: {commit: 0, errors: ['Identity frozen - a social recovery is in its 48h waiting period']}});
    const error = await caught(() => client.createScannerInvoice({newWallets: {chains: ['niles']}, name: 'x', amount: '4'}));
    check('any other refusal is not retried', error instanceof Error && assigns.length === 1);
  }

  {
    created.length = 0;
    const invoice = await client.createScannerInvoice({wallets: ['w1'], name: 'x', amount: '1'});
    check('existing wallets: no wallet created, none returned', created.length === 0 && invoice.wallets === undefined);
    check('existing wallets: the body carries no newWallets key', !('newWallets' in ((sentBody ?? {}) as object)));
  }

  {
    created.length = 0;
    const error = await caught(() => client.createScannerInvoice({newWallets: {chains: ['sep', 'niles']}, name: 'x', amount: '1'}));
    check('native on two chains is refused before any wallet is claimed', error instanceof Error && created.length === 0);
  }

  {
    const error = await caught(() => client.createScannerInvoice({wallets: ['w1'], newWallets: {chains: ['sep']}, name: 'x', amount: '1'}));
    check('wallets and newWallets together are refused', error instanceof Error && /not both/.test((error as Error).message));
  }

  {
    const error = await caught(() => client.createScannerInvoice({newWallets: {chains: []}, name: 'x', amount: '1'}));
    check('newWallets with no chains is refused', error instanceof Error && created.length === 0);
  }

  globalThis.fetch = original;

  {
    // Type level: test/types/invoice-new-wallets.ts must compile, which needs its @ts-expect-error on 'mpc-tss' to be used.
    const here = dirname(fileURLToPath(import.meta.url));
    let output = '';
    try {
      execFileSync(join(here, '..', 'node_modules', '.bin', 'tsc'), ['-p', join(here, 'types', 'tsconfig.json')], {encoding: 'utf8'});
    } catch (error) {
      output = String((error as {stdout?: string}).stdout ?? error);
    }
    check("newWallets.keyMethod's type takes only 'standard'", output === '', output);
  }

  if (failed) {
    console.error(`\n${failed} check(s) failed`);
    process.exit(1);
  }
  console.log('\nAll createScannerInvoice newWallets checks passed');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
