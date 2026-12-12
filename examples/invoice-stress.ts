/**
 * Invoice-creation stress test against the live testnet. It raises many
 * invoices in parallel and reports how fast each way of choosing a wallet is:
 *
 *   new     every invoice gets a brand-new wallet (`newWallets`)
 *   same    every invoice goes on one wallet, each with a different amount
 *   hybrid  existing ("old") wallets are reused round-robin with different
 *           amounts, and every Nth invoice gets a new wallet instead
 *
 * Run from the package root:
 *   npx tsx examples/invoice-stress.ts [options]
 *
 *   --mode new|same|hybrid|all   comma-separated; default all
 *   --count N                    invoices per mode (default 20)
 *   --concurrency N              invoices in flight at once (default 4)
 *   --chain niles                chain for the wallets (default niles)
 *   --currency native|USDT       default native
 *   --pool N                     hybrid: existing wallets to reuse (default 5)
 *   --new-every N                hybrid: every Nth invoice gets a new wallet (default 4)
 *   --keep                       keep the invoices; by default each is cancelled
 *                                straight after it is created, so the
 *                                pending-invoices cap never fills
 *   --json FILE                  also write every sample to FILE
 *
 * BENCH_PRIVATE_KEY reuses an identity (hex secp256k1); otherwise a fresh
 * Free identity is onboarded. Plan limits apply, so use an identity with room:
 *   - Free has 1 standard wallet per network, so `new` and `hybrid` refuse
 *     after the first wallet. `same` works on Free with --concurrency 3 or
 *     less (3 pending invoices).
 *   - For a real run, put the identity on Enterprise on testnet first:
 *     (plans are set by the Varnir operators; ask them on testnet).
 * New wallets are permanent: `new` with --count 100 uses up 100 wallets.
 *
 * Latency is from the call to the invoice id coming back (wallet creation
 * included for new wallets); cancels are timed separately. Refusals are
 * counted by kind (plan limit, rate limit, amount collision, wallet-claim
 * clash, auth, other),
 * since a refusal is fast and would flatter the latency figures.
 */
import {writeFile} from 'node:fs/promises';
import {buildApiKeyAuthHeaders, VarnirClient, type VarnirChainInput, type VarnirWallet} from '@varnir/chain-client';
import {
  classifyError,
  hybridWantsNewWallet,
  parseArgs,
  runPool,
  summarize,
  uniqueAmount,
  type Mode,
  type Sample,
  type StressOptions,
  type Summary,
} from './invoice-stress-lib.js';

// Where the time goes, summed over every request in a mode (requests overlap
// under concurrency, so these add up to more than the wall time).
type Phase = 'claim' | 'ledger' | 'index' | 'invoice' | 'cancel' | 'other';
const phaseTotals: Record<Phase, number> = {claim: 0, ledger: 0, index: 0, invoice: 0, cancel: 0, other: 0};
function phaseOf(url: string, method: string): Phase {
  if (url.includes('/pregen-pool/claim/')) return 'claim';
  if (/node\d-/.test(url) && method === 'POST') return 'ledger';
  if (url.includes('/cancel') && method === 'POST') return 'cancel';
  if (url.includes('/api/invoices') && method === 'POST') return 'invoice';
  if (url.includes('/wallets') || url.includes('/api/users/')) return 'index';
  return 'other';
}
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  const started = performance.now();
  try {
    return await realFetch(input, init);
  } finally {
    phaseTotals[phaseOf(url, init?.method ?? 'GET')] += performance.now() - started;
  }
}) as typeof fetch;

const ms = (value: number) => (Number.isFinite(value) ? `${Math.round(value)} ms` : '-');

async function cancelInvoice(client: VarnirClient, privateKeyHex: string, invoiceUrl: string, id: string): Promise<boolean> {
  const bodyText = JSON.stringify({id});
  const response = await fetch(`${new URL(invoiceUrl).origin}/api/invoices/${encodeURIComponent(id)}/cancel`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...buildApiKeyAuthHeaders('POST /api/invoices/cancel', bodyText, client.publicKeyHex!, privateKeyHex),
    },
    body: bodyText,
  });
  await response.text();
  return response.ok;
}

async function runMode(
  mode: Mode,
  client: VarnirClient,
  privateKeyHex: string,
  options: StressOptions,
): Promise<{samples: Sample[]; wallMs: number; phases: Record<Phase, number>}> {
  const chain = options.chain as VarnirChainInput;
  const salt = Math.floor(Math.random() * 1000);

  // Wallets for reuse are found before the clock starts.
  let reused: VarnirWallet[] = [];
  if (mode !== 'new') {
    const existing = (await client.listWallets()).filter((wallet) => wallet.chain === chain);
    reused = existing.length > 0 ? existing.slice(0, mode === 'same' ? 1 : options.pool) : [await client.createWallet(chain)];
    console.log(`  reusing ${reused.length} wallet(s): ${reused.map((w) => w.address).join(', ')}`);
  }

  for (const key of Object.keys(phaseTotals) as Phase[]) phaseTotals[key] = 0;
  const started = performance.now();
  const samples = await runPool(options.count, options.concurrency, async (index): Promise<Sample> => {
    const wantsNew = mode === 'new' || (mode === 'hybrid' && hybridWantsNewWallet(index, options.newEvery));
    const sample: Sample = {mode, wallet: wantsNew ? 'new' : 'reused', index, ms: 0, ok: false};
    const t0 = performance.now();
    try {
      const invoice = await client.createScannerInvoice({
        ...(wantsNew ? {newWallets: {chains: [chain]}} : {wallets: [reused[index % reused.length]!]}),
        name: `Stress ${mode} ${index + 1}`,
        amount: uniqueAmount(salt, index),
        currency: options.currency,
      });
      sample.ms = performance.now() - t0;
      sample.ok = true;
      sample.invoiceId = invoice.id;
      if (options.cancel) {
        const c0 = performance.now();
        sample.cancelOk = await cancelInvoice(client, privateKeyHex, invoice.url, invoice.id).catch(() => false);
        sample.cancelMs = performance.now() - c0;
      }
    } catch (error) {
      sample.ms = performance.now() - t0;
      sample.error = classifyError(error);
      sample.message = error instanceof Error ? error.message : String(error);
    }
    process.stdout.write(sample.ok ? '.' : 'x');
    return sample;
  });
  process.stdout.write('\n');
  return {samples, wallMs: performance.now() - started, phases: {...phaseTotals}};
}

function printSummary(label: string, summary: Summary) {
  const errors = Object.entries(summary.errors).map(([kind, n]) => `${kind} ${n}`).join(', ') || 'none';
  console.log(
    `  ${label.padEnd(14)} ok ${summary.ok}/${summary.count} | p50 ${ms(summary.p50)}, p90 ${ms(summary.p90)}, ` +
      `p99 ${ms(summary.p99)}, max ${ms(summary.max)} | ${summary.perSecond.toFixed(2)}/s | refused: ${errors}`,
  );
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const privateKeyHex = process.env.BENCH_PRIVATE_KEY ?? VarnirClient.generateKey('secp256k1').privateKeyHex;
  const client = await VarnirClient.onboard({network: 'testnet', privateKeyHex});
  console.log(
    `Identity ${client.identity}\n${options.count} invoice(s) per mode, ${options.concurrency} at once, ` +
      `on ${options.chain} in ${options.currency}${options.cancel ? ', cancelled after creation' : ', kept'}\n`,
  );

  const all: Sample[] = [];
  const results: {mode: Mode; summary: Summary}[] = [];
  for (const mode of options.modes) {
    console.log(`${mode}:`);
    const {samples, wallMs, phases} = await runMode(mode, client, privateKeyHex, options);
    all.push(...samples);
    const summary = summarize(samples, wallMs);
    results.push({mode, summary});
    printSummary('all', summary);
    if (mode === 'hybrid') {
      printSummary('reused wallet', summarize(samples.filter((s) => s.wallet === 'reused'), wallMs));
      printSummary('new wallet', summarize(samples.filter((s) => s.wallet === 'new'), wallMs));
    }
    const cancels = samples.filter((s) => s.cancelMs !== undefined);
    if (cancels.length > 0) {
      const failed = cancels.filter((s) => !s.cancelOk).length;
      const mean = cancels.reduce((a, s) => a + (s.cancelMs ?? 0), 0) / cancels.length;
      console.log(`  cancels        ${cancels.length - failed}/${cancels.length} ok, mean ${ms(mean)}`);
    }
    const ok = Math.max(1, summary.ok);
    console.log(
      `  time per ok invoice: claim ${ms(phases.claim / ok)}, ledger ${ms(phases.ledger / ok)}, ` +
        `index wait ${ms(phases.index / ok)}, invoice POST ${ms(phases.invoice / ok)}`,
    );
    const firstRefusal = samples.find((s) => !s.ok);
    if (firstRefusal) console.log(`  first refusal: ${firstRefusal.message}`);
    console.log('');
  }

  console.log('Mode       p50        p90        invoices/s');
  for (const {mode, summary} of results) {
    console.log(`${mode.padEnd(10)} ${ms(summary.p50).padEnd(10)} ${ms(summary.p90).padEnd(10)} ${summary.perSecond.toFixed(2)}`);
  }
  if (all.some((s) => s.error === 'PLAN_LIMIT')) {
    console.log('\nSome invoices hit a plan limit. Use an identity with room (see the comment at the top of this file).');
  }
  if (options.json) {
    await writeFile(options.json, JSON.stringify({options, identity: client.identity, results, samples: all}, null, 2));
    console.log(`\nWrote ${all.length} samples to ${options.json}`);
  }
}

main().catch((error) => {
  console.error('Stress test failed:', error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
