/**
 * The read-side / completeness methods a RECEIVING or SPENDING agent needs,
 * that an architect review flagged as missing: deposit visibility, invoice
 * lifecycle, listTransactions, the terminal `failed` state on
 * getTransfer/waitForTransfer, and listLedgerKeys.
 *
 * Plain assertions run by tsx, same shape as the other tests in this
 * package - fetch is stubbed per test with a small URL/method router, since
 * several of these methods hit more than one kind of endpoint (a gateway
 * read, the token registry, and a scanner-web API route) in a single call.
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

const own = VarnirClient.generateKey();
const identity = VarnirClient.computeIdentity(own.publicKeyHex);
const GATEWAY = 'http://g1.invalid';
const API_BASE = 'http://api.invalid';
const TOKEN_REGISTRY_STREAM = 'r'.repeat(64);

interface MockResponse {
  status?: number;
  body: unknown;
}

/** Builds a client whose config points at fixed test endpoints, and installs a URL/method router as `globalThis.fetch`. */
function clientWith(handler: (url: string, init?: RequestInit) => MockResponse | undefined) {
  const client = new VarnirClient({
    network: 'testnet',
    identity,
    privateKeyHex: own.privateKeyHex,
    endpoints: {
      gateways: [GATEWAY],
      ledgerNodes: ['http://node.invalid'],
      apiBaseUrl: API_BASE,
      tokenRegistryStream: TOKEN_REGISTRY_STREAM,
    },
  });
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const result = handler(url, init);
    if (!result) throw new Error(`unexpected fetch: ${init?.method ?? 'GET'} ${url}`);
    const text = typeof result.body === 'string' ? result.body : JSON.stringify(result.body);
    return new Response(text, {status: result.status ?? 200, headers: {'content-type': 'application/json'}});
  }) as typeof fetch;
  return client;
}

async function main() {
  const original = globalThis.fetch;
  try {
    // ---- 1. getDeposit ----------------------------------------------------
    {
      const client = clientWith((url) => {
        if (url.includes('/d/')) {
          return {
            body: {
              umid: {
                $umid: 'umid-credited',
                $tx: {$i: {admin: {multi: [{userStream: 'user-stream-1'}]}}},
              },
            },
          };
        }
        return undefined;
      });
      const status = await client.getDeposit('niles', 'tx-credited');
      check('a credited deposit reports confirmed', status.status === 'confirmed', JSON.stringify(status));
      check('it carries the crediting umid', status.umid === 'umid-credited');
      check('it carries the depositing user stream', status.userStream === 'user-stream-1');
      check('a confirmed deposit carries no l1 cross-check', status.l1 === null);
    }

    {
      const client = clientWith((url) => {
        if (url.includes('/d/')) return {body: 'Invalid UMID'};
        if (url.includes('/pull-verify/')) {
          return {body: {provider: 'infura', lookup: {found: true, blockNumber: 555, status: null}}};
        }
        return undefined;
      });
      const status = await client.getDeposit('sep', 'tx-pending');
      check('an uncredited but L1-visible deposit reports pending', status.status === 'pending', JSON.stringify(status));
      check('it carries the cross-check provider', status.l1?.provider === 'infura');
      check('it carries the cross-check block number', status.l1?.blockNumber === 555);
      check('no umid is claimed before crediting', status.umid === null && status.userStream === null);
    }

    {
      const client = clientWith((url) => {
        if (url.includes('/d/')) return {body: 'Invalid UMID'};
        if (url.includes('/pull-verify/')) return {status: 404, body: {error: 'not found'}};
        return undefined;
      });
      const status = await client.getDeposit('niles', 'tx-nothing');
      check(
        'neither Varnir crediting nor an L1 sighting reports unknown, not a hard not-found',
        status.status === 'unknown',
        JSON.stringify(status),
      );
      check('unknown carries no l1 detail', status.l1 === null);
    }

    // ---- 2. listTransactions -----------------------------------------------
    {
      const asked: string[] = [];
      const client = clientWith((url) => {
        asked.push(url);
        if (url.includes('/transactions')) {
          return {
            body: [
              {
                id: 'l2:umid-1',
                kind: 'l2',
                umid: 'umid-1',
                network: 'niles',
                token: 'native',
                amount: '1.5',
                from_id: identity,
                to_id: 'other-identity',
                status: 'confirmed',
                tx_hash: null,
                created_at: 1760000000000,
              },
            ],
          };
        }
        return undefined;
      });
      const rows = await client.listTransactions();
      check('listTransactions returns one row per activity-feed entry', Array.isArray(rows) && rows.length === 1, JSON.stringify(rows));
      check(
        'it defaults identity to this client and from/limit to 0/25',
        asked[0] === `${GATEWAY}/transactions?identity=${identity}&from=0&limit=25`,
        asked[0],
      );
      const row = rows[0];
      check('the snake_case feed row is projected to camelCase (from/to/when)', row.from === identity && row.to === 'other-identity' && row.when === 1760000000000, JSON.stringify(row));
      check('a deposit-style null txHash stays null, not undefined', row.txHash === null && row.kind === 'l2', JSON.stringify(row));
    }

    {
      const asked: string[] = [];
      const client = clientWith((url) => {
        asked.push(url);
        // A gateway bug (or a degenerate body) - never a documented shape
        // now: the feed answers [] and the SDK normalizes any non-array.
        if (url.includes('/transactions')) return {body: {unknown: 1}};
        return undefined;
      });
      const rows = await client.listTransactions({from: 10, limit: 5});
      check('a degenerate non-array response is normalized to an empty list, not surfaced as UnindexedFallback', Array.isArray(rows) && rows.length === 0, JSON.stringify(rows));
      check('custom paging and an explicit identity are forwarded as query params', asked[0] === `${GATEWAY}/transactions?identity=${identity}&from=10&limit=5`, asked[0]);
    }

    {
      const asked: string[] = [];
      const client = clientWith((url) => {
        asked.push(url);
        if (url.includes('/transactions')) return {body: [{id: 'l2:other-umid', kind: 'l2', umid: 'other-umid', network: 'niles', token: 'native', amount: '1', from_id: 'someone', to_id: identity, status: 'confirmed', tx_hash: null, created_at: 1760000000001}]};
        return undefined;
      });
      await client.listTransactions({identity: '9a1d4c0f7b23e8d6a5c4b3920e1f8d7c6b5a49382716f0e9d8c7b6a5948372f1'});
      check('an explicit identity overrides the default (the feed is a filter, not a credential)', asked[0] === `${GATEWAY}/transactions?identity=9a1d4c0f7b23e8d6a5c4b3920e1f8d7c6b5a49382716f0e9d8c7b6a5948372f1&from=0&limit=25`, asked[0]);
    }

    // ---- 3. listInvoices / getInvoice --------------------------------------
    {
      const rawInvoices = [
        {
          id: 'inv-1',
          owner: identity,
          wallet_id: 'wallet-1',
          wallet_ids: 'wallet-1,wallet-2',
          name: 'Widget',
          description: null,
          reference: null,
          amount: '10',
          currency: 'native',
          callback_url: null,
          created_at: 1000,
          address: 'TAAA',
          paid: true,
        },
        {
          id: 'inv-2',
          owner: identity,
          wallet_id: 'wallet-1',
          wallet_ids: null,
          name: 'Gadget',
          description: 'a gadget',
          reference: 'ref-2',
          amount: '5',
          currency: 'native',
          callback_url: 'https://example.test/hook',
          created_at: 2000,
          address: null,
          paid: false,
        },
      ];
      let invoiceHeaders: Record<string, string> = {};
      const client = clientWith((url, init) => {
        if (url === `${API_BASE}/api/users/${identity}/invoices`) {
          invoiceHeaders = (init?.headers ?? {}) as Record<string, string>;
          return {body: rawInvoices};
        }
        return undefined;
      });

      const invoices = await client.listInvoices();
      // The route now refuses an unsigned read (identity ids are public).
      check(
        'listInvoices signs the request (api key, timestamp and signature headers)',
        Boolean(invoiceHeaders['X-Varnir-Api-Key'] ?? invoiceHeaders['x-varnir-api-key']) &&
          Boolean(invoiceHeaders['X-Varnir-Signature'] ?? invoiceHeaders['x-varnir-signature']),
        JSON.stringify(Object.keys(invoiceHeaders)),
      );
      check('listInvoices returns every raw row, mapped', invoices.length === 2);
      check(
        'wallet_ids is split into walletIds',
        invoices[0].walletIds.length === 2 && invoices[0].walletIds[0] === 'wallet-1' && invoices[0].walletIds[1] === 'wallet-2',
        JSON.stringify(invoices[0].walletIds),
      );
      check(
        'a legacy row with no wallet_ids falls back to the single wallet_id',
        invoices[1].walletIds.length === 1 && invoices[1].walletIds[0] === 'wallet-1',
      );
      check('camelCase fields are mapped from their snake_case columns', invoices[1].callbackUrl === 'https://example.test/hook');
      check('createdAt is mapped from created_at', invoices[0].createdAt === 1000);
      check('paid status passes through', invoices[0].paid === true && invoices[1].paid === false);

      const found = await client.getInvoice('inv-2');
      check('getInvoice finds the matching invoice by id', found?.id === 'inv-2' && found?.name === 'Gadget');

      const missing = await client.getInvoice('nope');
      check('getInvoice returns null for an unknown id rather than throwing', missing === null);
    }

    // ---- 4. listLedgerKeys --------------------------------------------------
    // Reads the identity's `:stream` meta authorities + state `restrictions`
    // directly (single source, see ledger-keys-enriched.test.ts for the
    // scopes/policy/isOwner/role join coverage) - no more scanner route.
    {
      const meta = {authorities: [
        {public: 'pub-1', type: 'secp256k1', stake: 40, label: 'agent-1', umid: 'umid-key-1', hash: 'H1'},
        {public: 'pub-2', type: 'secp256k1', stake: 80, label: null, hash: 'H2'},
      ]};
      const state = {restrictions: {}};
      const client = clientWith((url) => {
        if (url.includes('/console/stream/') && url.includes('%3Astream')) return {body: meta};
        if (url.includes('/console/stream/')) return {body: state};
        return undefined;
      });
      const result = await client.listLedgerKeys();
      check('listLedgerKeys reads both authorities off the stream', result.length === 2 && result[1].stake === 80, JSON.stringify(result));
      // Not the owner (that is an exact stake 100), but not a plain proposer
      // either: 80 is the co-sign threshold Varnir.CryptoTransfer gates on, so
      // an authority that predates the label scheme still falls back to `dual`.
      check(
        'a stake-80 unlabeled key is not the owner, and falls back to dual',
        result[1].isOwner === false && result[1].role === 'dual',
        JSON.stringify(result[1]),
      );
    }

    // ---- 5. getTransfer / waitForTransfer terminal failed state -------------
    {
      const client = clientWith((url) => {
        if (url.includes('/receipt/')) return {body: 'Invalid UMID'};
        return undefined;
      });
      const receipt = await client.getTransfer('umid-pending');
      check('a still-pending transfer reads as null', receipt === null);
    }

    {
      const client = clientWith((url) => {
        if (url.includes('/receipt/')) {
          return {body: {confirmed: {success: true, umid: 'u', date: 123}, success: true, receipt: {ok: true}, time: 123}};
        }
        return undefined;
      });
      const receipt = await client.getTransfer('umid-ok');
      check('a confirmed transfer distinguishes success: true', receipt?.success === true, JSON.stringify(receipt));

      const resolved = await client.waitForTransfer('umid-ok', {timeoutMs: 50, intervalMs: 5});
      check('waitForTransfer resolves a successful transfer exactly as before', resolved.success === true);
    }

    {
      const client = clientWith((url) => {
        if (url.includes('/receipt/')) {
          return {
            body: {
              confirmed: {success: false, umid: 'u', date: 123, gasFee: '9000'},
              success: false,
              receipt: null,
              time: 123,
            },
          };
        }
        return undefined;
      });
      const receipt = await client.getTransfer('umid-failed');
      check('a failed withdrawal is a receipt, not a lack of one', receipt !== null);
      check('getTransfer distinguishes success: false from pending (null)', receipt?.success === false, JSON.stringify(receipt));

      let thrown: unknown;
      const started = Date.now();
      try {
        await client.waitForTransfer('umid-failed', {timeoutMs: 5_000, intervalMs: 5});
      } catch (error) {
        thrown = error;
      }
      const elapsedMs = Date.now() - started;
      check(
        'waitForTransfer rejects on a terminal failure with a coded VarnirError',
        thrown instanceof VarnirError && thrown.code === 'CONTRACT_REJECTED',
        String(thrown),
      );
      check('the failure message names the refunded gas fee', thrown instanceof Error && thrown.message.includes('9000'), String(thrown));
      check(
        'it rejects immediately rather than waiting out the timeout',
        elapsedMs < 1_000,
        `took ${elapsedMs}ms`,
      );
    }
  } finally {
    globalThis.fetch = original;
  }

  if (failed > 0) {
    console.error(`\n${failed} read-side-methods check(s) failed`);
    process.exit(1);
  }
  console.log('\nAll read-side-methods checks passed');
}

void main();
