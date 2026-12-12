/**
 * How long it takes to get a pay page from `createScannerInvoice({newWallets})` (the scanner-only path),
 * against the live testnet, with a breakdown of where the time goes (pool
 * claim, AssignOwner on the ledger, waiting for the wallet index, the
 * invoice POST, and loading the pay page itself).
 *
 * Run with: npx tsx examples/invoice-new-wallets-benchmark.ts [runs] [chain]
 * (from the package root). Defaults: 2 runs on 'niles'.
 * Set BENCH_PRIVATE_KEY to reuse an identity; otherwise a fresh one is made.
 * Each run raises one invoice; the Free plan allows 3 pending invoices.
 */
import {VarnirClient, type VarnirChainInput} from '@varnir/chain-client';

type Phase = 'claim' | 'ledger' | 'index' | 'invoice' | 'other';

function phaseOf(url: string, method: string): Phase {
  if (url.includes('/pregen-pool/claim/')) return 'claim';
  if (/node\d-/.test(url) && method === 'POST') return 'ledger';
  if (url.includes('/api/invoices') && method === 'POST') return 'invoice';
  if (url.includes('/wallets') || url.includes('/api/users/')) return 'index';
  return 'other';
}

const totals: Record<Phase, number> = {claim: 0, ledger: 0, index: 0, invoice: 0, other: 0};
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  const started = performance.now();
  try {
    return await realFetch(input, init);
  } finally {
    totals[phaseOf(url, init?.method ?? 'GET')] += performance.now() - started;
  }
}) as typeof fetch;

const ms = (value: number) => `${Math.round(value)} ms`;

async function main() {
  const runs = Number(process.argv[2] ?? 2);
  const chain = (process.argv[3] ?? 'niles') as VarnirChainInput;
  const privateKeyHex = process.env.BENCH_PRIVATE_KEY ?? VarnirClient.generateKey('secp256k1').privateKeyHex;
  const client = await VarnirClient.onboard({network: 'testnet', privateKeyHex});
  console.log(`Identity ${client.identity}, ${runs} run(s) on ${chain}\n`);

  for (let run = 1; run <= runs; run++) {
    for (const key of Object.keys(totals) as Phase[]) totals[key] = 0;
    const started = performance.now();
    const invoice = await client.createScannerInvoice({
      newWallets: {chains: [chain]},
      name: `Benchmark ${run}`,
      // Distinct amounts, so this also runs against a scanner without the
      // per-wallet collision rule.
      amount: String(run),
      currency: 'native',
    });
    const toPayPage = performance.now() - started;
    const pageStarted = performance.now();
    const page = await realFetch(invoice.url);
    await page.text();
    const pageLoad = performance.now() - pageStarted;
    console.log(
      `run ${run}: pay page URL after ${ms(toPayPage)} | claim ${ms(totals.claim)}, ledger ${ms(totals.ledger)}, ` +
        `index wait ${ms(totals.index)}, invoice POST ${ms(totals.invoice)} | page load ${ms(pageLoad)} (HTTP ${page.status}) | ${invoice.wallets?.[0]?.address}`,
    );
  }
}

main().catch((error) => {
  console.error('Benchmark failed:', error);
  process.exitCode = 1;
});
