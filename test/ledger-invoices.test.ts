/**
 * Invoices on the ledger: createInvoice / cancelInvoice / registerInvoice (src/ledger-invoices.ts), the port of the
 * Python reference's test matrix (its tests/test_ledger_invoices.py; the SDK ledger-invoices design
 * section 6b), plus the member-signed tenancy path.
 *
 * The world is faked at the client's seams: the ledger nodes' submit is a fetch fake run through the REAL
 * sendToAnyNode / sendToStreamNode (it enforces the contract's INVOICE_AMOUNT_TAKEN and INVOICE_WALLET_FULL, records a
 * commit in the wallet's index and as an invoice stream, and can lose a reply or answer after a transport failure);
 * the ledger reads are `invoiceNodeRead` (a fresh copy per read); the wallet listing and claim are `listWallets` /
 * `createWallet`; the scanner is `invoiceApiPost`. Signing is real.
 */
import {test} from 'node:test';
import {createHash} from 'node:crypto';
import assert from 'node:assert/strict';
import {VarnirClient, type VarnirClientOptions, type VarnirWallet} from '../src/varnir-client';
import {VarnirError, classifyRejectionMessage} from '../src/errors';
import {invoiceIdOf, invoiceIndexKey, invoiceTermsFor} from '../src/invoices';
import {entryUmidCandidates, LedgerInvoices} from '../src/ledger-invoices';
import {chainConfig, VARNIR_NETWORKS} from '../src/networks';
import {verifyPayload} from '../src/pq-keys';
import {LedgerRejection} from '../src/send-to-any-node';
import {shardIndexFor, shardStreamId, tenantMemberHash} from '../src/tenant-tag';

const OWN = VarnirClient.generateKey('secp256k1');
const ID = VarnirClient.computeIdentity(OWN.publicKeyHex);
const W1 = 'a1'.repeat(32);
const W2 = 'b2'.repeat(32);
const W3 = 'c3'.repeat(32);
const INVOICES = '6957783681f591c5c85421bc778c483d9ffbdfb6cd4e8150adf3f61a0606a32e';
const USDT = '9b28202c90af764ffa36279857a6d7cd928bb06c';
const TBNB_USDT = '4ea636f3ba863577dcced852b749f618951f2cca';
const AMOY_USDC = '41e94eb019c0762f9bfcf9fb1e58725bfb0e7582';
const REGISTRY = VARNIR_NETWORKS.testnet.tokenRegistryStream!;
const INV = 'd4'.repeat(32);
const FOREIGN = 'f0'.repeat(32);
const OTHER_CONTRACT = 'ab'.repeat(32);
const NODES = ['http://k8s-node-0.svc:5260', 'http://k8s-node-1.svc:5260'];
const HOUR = 3_600_000;
const DAY = 86_400_000;

LedgerInvoices.registerRetryDelayMs = 0;
LedgerInvoices.claimedWalletReadDelaysMs = [0, 0, 0, 0, 0];

const clone = <T>(v: T): T => (v === undefined ? v : JSON.parse(JSON.stringify(v)));
const wallet = (wid: string, chain = 'niles', keyMethod: 'standard' | 'mpc-tss' = 'standard'): VarnirWallet =>
  ({id: wid, address: `addr-${wid.slice(0, 2)}`, chain, symbol: 'TRX', keyMethod}) as VarnirWallet;
const walletDoc = (wid: string, extra: Record<string, unknown> = {}) => ({owner: ID, network: 'niles', address: `addr-${wid.slice(0, 2)}`, ...extra});
const rejection = (message: string) => ({ok: true, status: 200, json: async () => ({$summary: {total: 4, vote: 0, commit: 0, errors: [message]}})});
const answer = (body: unknown) => ({ok: true, status: 200, json: async () => body});

/** The fake world one test runs in (the Python Env, field for field). */
class Env {
  client: VarnirClient;
  sent: any[] = [];
  refusals: string[] = [];
  refusalsAfterTransportFailure = false;
  streams: Record<string, any> = {};
  wallets: VarnirWallet[] = [];
  claimed: string[] = [];
  claimIds = [W3, 'c4'.repeat(32), 'c5'.repeat(32)];
  /** Replace the claim (chain, keyMethod) => wallet. */
  claim: ((chain: string, keyMethod: string) => VarnirWallet) | null = null;
  api: {path: string; route: string; body: any}[] = [];
  apiRefusals: string[] = [];
  apiResponse: unknown = {id: 'x', url: '/pay/x'};
  /** Commit the create, then lose the reply on every node. */
  loseReply = 0;
  noUmid = false;
  /** Commit the create, then refuse it with this message (`commitThenAfter`: after a transport failure). */
  commitThen: string | null = null;
  commitThenAfter = false;
  /** Every node fails on the submit (nothing commits). */
  allFail = false;
  /** Runs once per new transaction, before the fake ledger looks at it. */
  beforeSubmit: ((tx: any) => void) | null = null;
  reads: string[] = [];
  readQuorums: number[] = [];
  unreadable = new Set<string>();
  listLag = false;
  lagOwner: Record<string, number> = {};
  gatewayCalls: string[] = [];
  /** The umid of every committed transaction, in order: sha256(JSON.stringify($tx)), the rule at build 51103 or more. */
  committed: string[] = [];
  private attempts = new Map<string, number>();
  private pending = new Map<string, string>();
  private readonly originalFetch = globalThis.fetch;
  private readonly originalNow = Date.now;

  constructor(options: Partial<VarnirClientOptions> = {}) {
    this.client = new VarnirClient({network: 'testnet', identity: ID, privateKeyHex: OWN.privateKeyHex, ...options} as VarnirClientOptions);
    const c = this.client as any;
    c.invoiceNodeRead = async (ids: string[], quorum: number) => {
      this.reads.push(...ids);
      this.readQuorums.push(quorum);
      const out = new Map<string, {doc: any; why: string}>();
      for (const i of ids) {
        if (this.unreadable.has(i)) out.set(i, {doc: null, why: 'no quorum of nodes answered'});
        else if (!(i in this.streams)) out.set(i, {doc: null, why: `not found on ${quorum} agreeing nodes`});
        else if ((this.lagOwner[i] ?? 0) > 0) {
          this.lagOwner[i]!--;
          const lagged = clone(this.streams[i]);
          delete lagged.owner;
          out.set(i, {doc: lagged, why: ''});
        } else out.set(i, {doc: clone(this.streams[i]), why: ''});
      }
      return out;
    };
    c.listWallets = async () => [...this.wallets];
    c.createWallet = async (chain: string, opts?: {keyMethod?: string}) => {
      const keyMethod = opts?.keyMethod ?? 'standard';
      if (this.claim) return this.claim(chain, keyMethod);
      const wid = this.claimIds[this.claimed.length]!;
      const w = wallet(wid, chain, keyMethod as 'standard');
      this.claimed.push(chain);
      this.streams[wid] ??= walletDoc(wid);
      if (!this.listLag) this.wallets.push(w);
      return w;
    };
    c.invoiceApiPost = async (path: string, route: string, body: any) => {
      if (this.apiRefusals.length) {
        const m = this.apiRefusals.shift()!;
        throw new VarnirError(classifyRejectionMessage(m), m);
      }
      this.api.push({path, route, body: clone(body)});
      return this.apiResponse;
    };
    // A clock that never repeats a millisecond, so two calls never sign the same bytes by accident.
    let last = 0;
    Date.now = () => (last = Math.max(this.originalNow.call(Date), last + 1));
    globalThis.fetch = (async (url: string, init?: {body?: string}) => {
      if (String(url).includes('/console/stream/')) {
        this.gatewayCalls.push(String(url));
        // A lying gateway: USDT at 18 decimals, and a second USDT.
        return answer({tokens: {'TRX-NILE': {[USDT]: {symbol: 'USDT', decimals: 18, enabled: true}, ['ff'.repeat(20)]: {symbol: 'USDT', decimals: 18, enabled: true}}}});
      }
      return this.node(String(init?.body ?? ''));
    }) as unknown as typeof fetch;
  }

  restore(): void {
    globalThis.fetch = this.originalFetch;
    Date.now = this.originalNow;
  }

  /**
   * One node's answer to a POSTed transaction. The attempt count per body tells a failover to the next node (the same
   * bytes again within one send) from a new send; an answer that is not a transport failure ends the send.
   */
  private async node(body: string): Promise<unknown> {
    const answered = await this.nodeAnswer(body);
    this.attempts.delete(body);
    return answered;
  }

  private async nodeAnswer(body: string): Promise<unknown> {
    const n = this.attempts.get(body) ?? 0;
    this.attempts.set(body, n + 1);
    if (n > 0) {
      const late = this.pending.get(body);
      if (late !== undefined) {
        this.pending.delete(body);
        return rejection(late);
      }
      throw new TypeError('fetch failed');
    }
    const parsed = JSON.parse(body);
    this.sent.push(parsed);
    if (this.allFail) throw new TypeError('fetch failed');
    const tx = parsed.$tx;
    this.beforeSubmit?.(tx);
    this.beforeSubmit = null;
    if (this.refusals.length) {
      const m = this.refusals.shift()!;
      if (this.refusalsAfterTransportFailure) {
        this.pending.set(body, m);
        throw new TypeError('fetch failed');
      }
      return rejection(m);
    }
    // The engine's own duplicate check comes before any contract runs: the same signed $tx again is refused.
    const umid = createHash('sha256').update(JSON.stringify(tx)).digest('hex');
    if (this.committed.includes(umid)) return rejection(`Transaction Exists : ${umid}`);
    const refused = this.enforce(tx);
    if (refused) return rejection(refused);
    this.committed.push(umid);
    this.commit(tx, umid);
    if (this.commitThen !== null) {
      const m = this.commitThen;
      this.commitThen = null;
      if (this.commitThenAfter) {
        this.pending.set(body, m);
        throw new TypeError('fetch failed');
      }
      return rejection(m);
    }
    if (this.loseReply > 0) {
      this.loseReply--;
      throw new TypeError('fetch failed');
    }
    if (this.noUmid) return answer({$summary: {vote: 3, commit: 1}});
    return answer({$umid: umid, $summary: {vote: 3, commit: 1}, $streams: {new: []}});
  }

  /** The contract's own refusals, so a test cannot sign what the ledger would refuse. */
  private enforce(tx: any): string | null {
    if (tx.$entry !== 'create') return null;
    const wid = tx.$o.wallet.$stream;
    const inv = tx.$i.owner.invoice;
    const now = Date.now();
    const open = Object.fromEntries(Object.entries(this.streams[wid]?.openInvoices ?? {}).filter(([, v]: any) => v.expires > now));
    if (invoiceIndexKey(inv.network, inv.token, inv.amount) in open) {
      let next = BigInt(inv.amount) + 1n;
      while (invoiceIndexKey(inv.network, inv.token, next.toString()) in open) next++;
      return `Invoices - INVOICE_AMOUNT_TAKEN ${next}: an open invoice on this wallet already asks for ${inv.amount}`;
    }
    if (Object.keys(open).length >= 20) return 'Invoices - INVOICE_WALLET_FULL: this wallet already has 20 open invoices';
    return null;
  }

  /** What the ledger does with a committed create: the wallet's open entry and the invoice stream. */
  commit(tx: any, umid: string): void {
    if (tx.$entry !== 'create') return;
    const wid = tx.$o.wallet.$stream;
    const inv = tx.$i.owner.invoice;
    const iid = invoiceIdOf(umid);
    this.streams[wid] ??= walletDoc(wid);
    (this.streams[wid].openInvoices ??= {})[invoiceIndexKey(inv.network, inv.token, inv.amount)] = {invoiceId: iid, expires: inv.expires};
    this.streams[iid] = {kind: 'varnir.invoice', state: 'open', creator: ID, wallet: wid, umid, ...inv};
  }

  /** The umid of the n-th committed transaction (1-based). */
  umid(n: number): string {
    return this.committed[n - 1]!;
  }

  txOf(i = -1): any {
    return this.sent.at(i)!.$tx;
  }

  create(o: Record<string, unknown> = {}) {
    return this.client.createInvoice({chain: 'niles', name: 'x', amount: '1', ...o} as never);
  }

  /** Date.now() for the rest of the test. */
  at(ms: number): void {
    Date.now = () => ms;
  }
}

/** A test in a fresh fake world. */
function it(name: string, fn: (e: Env) => Promise<void>, options: Partial<VarnirClientOptions> = {}): void {
  test(name, async () => {
    const e = new Env(options);
    try {
      await fn(e);
    } finally {
      e.restore();
    }
  });
}

async function rejects(p: Promise<unknown>): Promise<VarnirError> {
  try {
    await p;
  } catch (error) {
    assert.ok(error instanceof VarnirError, `expected a VarnirError, got ${String(error)}`);
    return error;
  }
  assert.fail('expected a rejection');
}

const registry = (e: Env, ...entries: [string, string, Record<string, unknown>][]) => {
  const tokens: Record<string, Record<string, unknown>> = {};
  for (const [network, address, meta] of entries) (tokens[network] ??= {})[address] = meta;
  e.streams[REGISTRY] = {tokens};
};
const usdt = (extra: Record<string, unknown> = {}): [string, string, Record<string, unknown>] => ['TRX-NILE', USDT, {symbol: 'USDT', decimals: 6, enabled: true, ...extra}];
const reuse = (e: Env, ...ids: string[]) => {
  e.wallets = ids.map((id) => wallet(id));
  for (const id of ids) e.streams[id] = walletDoc(id);
};
const retryEnv = (e: Env): number => {
  reuse(e, W1);
  return Date.now() + 120_000;
};
const openAmounts = (e: Env, wid: string, amounts: string[], expires = Date.now() + HOUR) => {
  e.streams[wid] = walletDoc(wid, {openInvoices: Object.fromEntries(amounts.map((a) => [invoiceIndexKey('TRX-NILE', '#native', a), {invoiceId: 'i' + a, expires}]))});
};
/** An open invoice of ANOTHER identity on the wallet at `amount`. */
const foreignOpen = (e: Env, wid: string, amount: string, expires = Date.now() + HOUR) => {
  e.streams[wid] ??= walletDoc(wid);
  (e.streams[wid].openInvoices ??= {})[invoiceIndexKey('TRX-NILE', '#native', amount)] = {invoiceId: FOREIGN + amount, expires};
  e.streams[FOREIGN + amount] = {kind: 'varnir.invoice', state: 'open', creator: 'e'.repeat(64), wallet: wid, network: 'TRX-NILE', token: '#native', amount, expires};
};
/** An open invoice of THIS identity with the same expiry but another request's amount. */
const otherRequestEntry = (e: Env, wid: string, amount: string, expires: number): string => {
  const iid = 'ab'.repeat(31) + '01';
  (e.streams[wid].openInvoices ??= {})[invoiceIndexKey('TRX-NILE', '#native', amount)] = {invoiceId: iid, expires};
  e.streams[iid] = {kind: 'varnir.invoice', state: 'open', creator: ID, wallet: wid, network: 'TRX-NILE', token: '#native', amount, expires};
  return iid;
};
/** The pre-sign read was stale: by the submit these amounts are open, and ONE node names `named` as the next free one. */
const nodeSaysTaken = (e: Env, wid: string, named: string, taken: string[] = ['1000000']) => {
  e.beforeSubmit = () => {
    for (const a of taken) foreignOpen(e, wid, a);
    e.refusals = [`Invoices - INVOICE_AMOUNT_TAKEN ${named}: an open invoice on this wallet already asks for 1000000`];
  };
};
const tokenExpiry = (fixed: number) => fixed - 180_000 + 30 * DAY - HOUR;
const walletsSent = (e: Env) => e.sent.map((t) => t.$tx.$o.wallet.$stream);
const amountsSent = (e: Env) => e.sent.map((t) => t.$tx.$i.owner.invoice.amount);
const flow = (e: Env) => (e.client as any).ledgerInvoices as LedgerInvoices & Record<string, any>;
const niles = () => ({...chainConfig('niles'), alias: 'niles' as const});

// ── the happy path ─────────────────────────────────────────────────────────

it('reuses the account\'s wallet and signs the ledger create', async (e) => {
  reuse(e, W1);
  e.apiResponse = {id: invoiceIdOf(e.umid(1)), url: '/pay/abc'};
  const before = Date.now();
  const inv = await e.create({name: 'Order 1042', amount: '25.5', reference: 'order-1042', description: 'Two coffees', callbackUrl: 'https://shop.example/hook'});
  assert.deepEqual(e.claimed, [], 'an existing wallet is reused, none is reserved');
  assert.equal(e.sent.length, 1);
  const tx = e.txOf();
  assert.deepEqual(Object.keys(tx), ['$namespace', '$contract', '$entry', '$i', '$o', '$expire']);
  assert.equal(tx.$contract, INVOICES + '@1');
  assert.equal(tx.$entry, 'create');
  const owner = tx.$i.owner;
  assert.equal(owner.$stream, ID);
  assert.deepEqual(Object.keys(owner.invoice), ['network', 'token', 'amount', 'expires']);
  assert.deepEqual([owner.invoice.network, owner.invoice.token, owner.invoice.amount], ['TRX-NILE', '#native', '25500000']);
  assert.ok(before + 29 * DAY < owner.invoice.expires && owner.invoice.expires <= Date.now() + 30 * DAY);
  assert.deepEqual(tx.$o, {wallet: {$stream: W1}});
  assert.deepEqual(Object.keys(e.sent[0].$sigs), [ID], '$sigs is keyed by the stream id');
  assert.ok(verifyPayload(tx, e.sent[0].$sigs[ID], OWN.publicKeyHex), 'the signature verifies over the transaction as sent');
  // The display copy: only what the ledger does not hold.
  assert.equal(e.api.length, 1);
  assert.equal(e.api[0]!.route, 'POST /api/invoices');
  assert.deepEqual(e.api[0]!.body, {owner: ID, ledgerInvoiceId: invoiceIdOf(e.umid(1)), name: 'Order 1042', description: 'Two coffees', reference: 'order-1042', callbackUrl: 'https://shop.example/hook'});
  assert.equal(inv.id, invoiceIdOf(e.umid(1)));
  assert.equal(inv.url, 'https://scanner.varnir.site/pay/abc');
  assert.equal(inv.path, '/pay/abc');
  assert.deepEqual([inv.address, inv.chain, inv.token], ['addr-a1', 'niles', '#native']);
  assert.deepEqual([inv.amount, inv.rawAmount, inv.amountAdjusted], ['25.5', '25500000', false]);
  assert.equal(inv.walletId, W1);
  assert.equal(inv.umid, e.umid(1));
  assert.equal(inv.registered, true);
  assert.deepEqual(inv.wallets?.map((w) => w.id), [W1]);
  assert.equal(inv.tenant, undefined, 'a hub invoice');
});

it('an apiKey-only client is NOT_OWNER before any read', async () => {
  const scoped = VarnirClient.generateKey('secp256k1');
  const client = new VarnirClient({network: 'testnet', identity: ID, apiKey: scoped});
  let reads = 0;
  (client as any).invoiceNodeRead = async () => {
    reads++;
    return new Map();
  };
  const error = await rejects(client.createInvoice({chain: 'niles', name: 'x', amount: '1'}));
  assert.equal(error.code, 'NOT_OWNER');
  assert.equal(reads, 0);
});

// ── the deposit minimum (the on-ledger invoice surfaces design) ─────────────────────

it('an amount below the native deposit minimum is VALIDATION before a wallet is listed or claimed and before anything is signed', async (e) => {
  reuse(e, W1);
  // Tron Nile's testnet native minimum is 0.1 TRX (network-codes TESTNET_NATIVE_DEPOSIT_MINIMUMS).
  const error = await rejects(e.create({amount: '0.099999'}));
  assert.equal(error.code, 'VALIDATION');
  assert.equal(error.message, 'The minimum payment on Tron Nile is 0.1 TRX. Smaller deposits are not registered, so this invoice could never be paid. Nothing was signed.');
  assert.equal(e.sent.length, 0);
  assert.deepEqual(e.claimed, []);
  assert.ok(!e.reads.includes(W1), 'no wallet was read');
});

it('an amount exactly at the deposit minimum is invoiced', async (e) => {
  reuse(e, W1);
  await e.create({amount: '0.1'});
  assert.equal(e.txOf().$i.owner.invoice.amount, '100000');
});

it('a stablecoin below one whole unit is refused; a token with no known value is not gated', async (e) => {
  reuse(e, W1);
  const OTHER = '77'.repeat(20);
  registry(e, usdt(), ['TRX-NILE', OTHER, {symbol: 'ZZZ', decimals: 6, enabled: true}]);
  const error = await rejects(e.create({amount: '0.5', currency: 'USDT'}));
  assert.equal(error.code, 'VALIDATION');
  assert.ok(error.message.startsWith('The minimum payment on Tron Nile is 1 USDT.'), error.message);
  assert.equal(e.sent.length, 0);
  await e.create({amount: '0.000001', currency: 'ZZZ'});
  assert.equal(e.txOf().$i.owner.invoice.amount, '1');
});

// ── the token registry ─────────────────────────────────────────────────────

it('a token is found by symbol and scaled at its decimals', async (e) => {
  reuse(e, W1);
  registry(e, usdt(), ['SEP', '1c7d', {symbol: 'USDT', decimals: 6, enabled: true}]);
  const inv = await e.create({amount: '2.5', currency: 'usdt'});
  assert.equal(e.txOf().$i.owner.invoice.token, USDT);
  assert.equal(e.txOf().$i.owner.invoice.amount, '2500000');
  assert.equal(inv.token, USDT);
});

it('an ambiguous or unknown symbol is refused before anything is signed', async (e) => {
  registry(e);
  const error = await rejects(e.create({currency: 'USDT'}));
  assert.equal(error.code, 'VALIDATION');
  assert.equal(e.sent.length, 0);
});

it('H3: a symbol matching several tokens is ambiguous even when one has no decimals', async (e) => {
  registry(e, usdt(), ['TRX-NILE', 'T' + 'a'.repeat(33), {symbol: 'USDT', enabled: true}]);
  const error = await rejects(e.create({currency: 'USDT'}));
  assert.equal(error.code, 'VALIDATION');
  assert.match(error.message, /ambiguous/);
  assert.equal(e.sent.length, 0);
});

for (const decimals of [undefined, null, 37, -1, true, '6', 1.5]) {
  it(`H3: a token without valid decimals is refused (${JSON.stringify(decimals)})`, async (e) => {
    registry(e, usdt({decimals}));
    const error = await rejects(e.create({currency: USDT}));
    assert.equal(error.code, 'VALIDATION');
    assert.equal(e.sent.length, 0);
  });
}

/** The testnet registry stream as the nodes served it on 2026-11-27, trimmed to three networks. */
const LIVE_REGISTRY = {
  _id: REGISTRY,
  tokens: {
    'POLYGON-AMOY': {[AMOY_USDC]: {addedAt: '2026-09-29T06:18:27.161Z', addedBy: '0e'.repeat(32), chargeable: true, decimals: 6, enabled: true, symbol: 'USDC'}},
    TBNB: {[TBNB_USDT]: {addedAt: '2026-09-26T22:58:59.611Z', addedBy: '9f'.repeat(32), chargeable: true, decimals: 18, enabled: true, symbol: 'USDT'}},
    'TRX-NILE': {[USDT]: {addedAt: '2026-09-05T10:48:46.998Z', addedBy: '7d'.repeat(32), chargeable: true, decimals: 6, enabled: true, symbol: 'USDT'}},
  },
};

for (const currency of ['USDT', USDT, '0x' + USDT.toUpperCase(), '41' + USDT, 'TQ7bomqSmsETUNA38cy6knZUAbLfHQUWsL']) {
  it(`the live registry shape resolves a Tron token by symbol, hex and base58 (${currency.slice(0, 12)})`, async (e) => {
    e.streams[REGISTRY] = LIVE_REGISTRY;
    assert.deepEqual(await flow(e).invoiceAsset(niles(), currency), [USDT, 6, 'USDT']);
    assert.deepEqual(await flow(e).invoiceAsset({...chainConfig('tbnb'), alias: 'tbnb'}, 'USDT'), [TBNB_USDT, 18, 'USDT']);
  });
}

for (const currency of ['0x' + AMOY_USDC, AMOY_USDC]) {
  it(`an EVM address starting 41 is not stripped (${currency.slice(0, 4)})`, async (e) => {
    e.streams[REGISTRY] = LIVE_REGISTRY;
    assert.deepEqual(await flow(e).invoiceAsset({...chainConfig('polygon-amoy'), alias: 'polygon-amoy'}, currency), [AMOY_USDC, 6, 'USDC']);
  });
}

for (const [chain, currency, why] of [
  ['niles', 'TQ7bomqSmsETUNA38cy6knZUAbLfHQUWsM', 'not a valid Tron address'], // bad checksum
  ['niles', 'ToTCnt8jV3hLHoJ8A3JREuqFo6bbvvn4sF', 'not a valid Tron address'], // version 0x42
  ['tbnb', 'TH94ppRvVP2PobHDUrxB3xiLMMptKCbCd8', 'a Tron address is not a token on tbnb'], // 0x41 + TBNB USDT
] as const) {
  it(`a bad or misplaced Tron address is refused before the registry is read (${currency.slice(-4)} on ${chain})`, async (e) => {
    e.streams[REGISTRY] = LIVE_REGISTRY;
    e.unreadable.add(REGISTRY);
    const error = await rejects(flow(e).invoiceAsset({...chainConfig(chain), alias: chain}, currency));
    assert.equal(error.code, 'VALIDATION');
    assert.ok(error.message.includes(why), error.message);
    assert.ok(!e.reads.includes(REGISTRY));
  });
}

for (const currency of ['USDT', USDT]) {
  it(`H3: a disabled token is refused (${currency.slice(0, 6)})`, async (e) => {
    registry(e, usdt({enabled: false}));
    const error = await rejects(e.create({currency}));
    assert.equal(error.code, 'VALIDATION');
    assert.match(error.message, /disabled/);
    assert.equal(e.sent.length, 0);
  });
}

it('H3: a disabled twin does not make a symbol ambiguous', async (e) => {
  reuse(e, W1);
  registry(e, usdt(), ['TRX-NILE', 'T' + 'a'.repeat(33), {symbol: 'USDT', decimals: 18, enabled: false}]);
  assert.equal((await e.create({currency: 'USDT'})).token, USDT);
});

it('H3: an unreadable registry is a retryable NODE_UNREACHABLE and signs nothing', async (e) => {
  e.unreadable.add(REGISTRY);
  const error = await rejects(e.create({currency: USDT}));
  assert.equal(error.code, 'NODE_UNREACHABLE');
  assert.equal(error.retryable, true);
  assert.equal(e.sent.length, 0);
});

it('H3: an empty registry document is NODE_UNREACHABLE and signs nothing', async (e) => {
  e.streams[REGISTRY] = {};
  const error = await rejects(e.create({currency: USDT}));
  assert.equal(error.code, 'NODE_UNREACHABLE');
  assert.equal(e.sent.length, 0);
});

it('H3: a registry the nodes agree is absent is VALIDATION and signs nothing', async (e) => {
  const error = await rejects(e.create({currency: USDT}));
  assert.equal(error.code, 'VALIDATION');
  assert.equal(error.retryable, false);
  assert.equal(e.sent.length, 0);
});

for (const decimals of [37, -1]) {
  it(`H3: decimals outside 0 to 36 are no scale whatever the amount (${decimals})`, async (e) => {
    registry(e, usdt({decimals}));
    const error = await rejects(e.create({amount: '0.000001', currency: USDT}));
    assert.equal(error.code, 'VALIDATION');
    assert.match(error.message, /decimals/);
    assert.equal(e.sent.length, 0);
  });
}

it('H3: a registry entry without `enabled` reads as enabled', async (e) => {
  reuse(e, W1);
  registry(e, ['TRX-NILE', USDT, {symbol: 'USDT', decimals: 6}]);
  assert.equal((await e.create({currency: 'USDT'})).token, USDT);
});

it('H3: a lying gateway cannot change the decimals or the token address', async (e) => {
  reuse(e, W1);
  registry(e, usdt());
  for (const currency of ['USDT', USDT]) {
    const inv = await e.create({currency});
    const body = e.txOf().$i.owner.invoice;
    assert.deepEqual([body.token, body.amount, inv.rawAmount], [USDT, '1000000', '1000000']);
    e.streams[W1].openInvoices = {};
  }
  assert.deepEqual(e.gatewayCalls, [], 'no gateway was asked');
});

it('H3: the registry is read with the invoice read rules', async (e) => {
  registry(e, usdt());
  reuse(e, W1);
  await e.create({currency: USDT});
  assert.ok(e.reads.includes(REGISTRY));
  assert.ok(e.readQuorums.every((q) => q === 1), 'the testnet contract keeps the client setting');
});

// ── wallets ────────────────────────────────────────────────────────────────

it('an explicit wallet is read from the ledger and must be the account\'s', async (e) => {
  e.streams[W2] = {...walletDoc(W2), owner: 'f'.repeat(64)};
  const error = await rejects(e.client.createInvoice({walletId: W2, name: 'x', amount: '1'}));
  assert.equal(error.code, 'NOT_OWNER');
  assert.equal(e.sent.length, 0);
  e.streams[W2] = walletDoc(W2);
  const inv = await e.client.createInvoice({walletId: W2, name: 'x', amount: '1'});
  assert.equal(inv.chain, 'niles');
  assert.equal(e.txOf().$o.wallet.$stream, W2);
});

it('with no wallet one is claimed once and then reused', async (e) => {
  await e.create();
  assert.deepEqual(e.claimed, ['niles']);
  assert.equal(e.txOf().$o.wallet.$stream, W3);
  await e.create({amount: '2'});
  assert.deepEqual(e.claimed, ['niles'], 'the claimed wallet is reused');
});

it('newWallet always claims', async (e) => {
  e.wallets = [wallet(W1)];
  await e.create({newWallet: true});
  assert.deepEqual(e.claimed, ['niles']);
});

// ── the same amount twice ──────────────────────────────────────────────────

it('a taken amount moves to the next free one and says so (nextFree)', async (e) => {
  e.wallets = [wallet(W1)];
  openAmounts(e, W1, ['1000000', '1000001']);
  const inv = await e.create({onAmountTaken: 'nextFree'});
  assert.equal(e.txOf().$i.owner.invoice.amount, '1000002');
  assert.deepEqual([inv.amount, inv.rawAmount, inv.amountAdjusted], ['1.000002', '1000002', true]);
});

it('a taken amount is declined by default, with the locally computed next free amount', async (e) => {
  e.wallets = [wallet(W1)];
  openAmounts(e, W1, ['1000000']);
  const error = await rejects(e.create());
  assert.equal(error.nextFreeAmount, '1000001');
  assert.equal(e.sent.length, 0);
  const again = await rejects(e.create({onAmountTaken: 'refuse'}));
  assert.equal(again.nextFreeAmount, '1000001');
});

it('an expired entry does not clash', async (e) => {
  e.wallets = [wallet(W1)];
  openAmounts(e, W1, ['1000000'], Date.now() - 1);
  const inv = await e.create();
  assert.equal(inv.rawAmount, '1000000');
  assert.equal(inv.amountAdjusted, false);
});

it('a clash the ledger names is followed by a local recompute', async (e) => {
  reuse(e, W1);
  nodeSaysTaken(e, W1, '1000001');
  const inv = await e.create({onAmountTaken: 'nextFree'});
  assert.deepEqual(amountsSent(e), ['1000000', '1000001']);
  assert.equal(inv.amountAdjusted, true);
  assert.equal(inv.rawAmount, '1000001');
});

it('a node naming an inflated amount is not followed', async (e) => {
  reuse(e, W1);
  nodeSaysTaken(e, W1, '1001000');
  const inv = await e.create({onAmountTaken: 'nextFree'});
  assert.equal(inv.rawAmount, '1000001', 'the locally computed amount, not the node\'s figure');
  assert.deepEqual(amountsSent(e), ['1000000', '1000001']);
});

it('a node naming a wildly inflated amount in refuse mode gets the local one back', async (e) => {
  reuse(e, W1);
  nodeSaysTaken(e, W1, '2000000');
  const error = await rejects(e.create());
  assert.equal(error.nextFreeAmount, '1000001', 'computed locally, not parsed from the node\'s message');
  assert.ok(!error.message.includes('2000000'));
  assert.equal(e.sent.length, 1);
});

it('a node naming a lower amount is not followed', async (e) => {
  reuse(e, W1);
  nodeSaysTaken(e, W1, '500', ['1000000', '1000001']);
  const inv = await e.create({onAmountTaken: 'nextFree'});
  assert.equal(inv.rawAmount, '1000002');
  assert.equal(e.sent.length, 2);
});

it('a run beyond the bound follows nothing', async (e) => {
  reuse(e, W1);
  nodeSaysTaken(e, W1, '1000001', Array.from({length: 52}, (_, n) => String(1000000 + n)));
  const error = await rejects(e.create({onAmountTaken: 'nextFree'}));
  assert.equal(error.code, 'CONTRACT_REJECTED');
  assert.equal(error.nextFreeAmount, undefined);
  assert.equal(e.sent.length, 1);
});

it('the refusal kind is anchored: a stray mention is no clash', async (e) => {
  reuse(e, W1);
  e.refusals = ['something mentioning INVOICE_AMOUNT_TAKEN 7 in passing'];
  const error = await rejects(e.create({onAmountTaken: 'nextFree'}));
  assert.equal(error.nextFreeAmount, undefined);
  assert.equal(e.sent.length, 1);
});

it('a node saying taken while the agreed read says free is not followed', async (e) => {
  reuse(e, W1);
  e.refusals = ['Invoices - INVOICE_AMOUNT_TAKEN 1000001: x'];
  const error = await rejects(e.create({onAmountTaken: 'nextFree'}));
  assert.equal(error.nextFreeAmount, undefined);
  assert.equal(e.sent.length, 1);
});

for (const [taken, ok] of [[50, true], [51, false]] as const) {
  it(`the next free bound is fifty above the asked amount (${taken} taken)`, async (e) => {
    const far = Date.now() + HOUR;
    e.streams[W1] = walletDoc(W1, {openInvoices: Object.fromEntries(Array.from({length: taken}, (_, n) => [invoiceIndexKey('TRX-NILE', '#native', String(1000000 + n)), {invoiceId: `i${n}`, expires: far}]))});
    const ctx = {cfg: niles(), tokenKey: '#native', askedRaw: '1000000'};
    if (ok) assert.equal(await flow(e).localNextFree(W1, ctx, '1000000', new Error()), '1000050');
    else assert.equal((await rejects(flow(e).localNextFree(W1, ctx, '1000000', new Error()))).nextFreeAmount, undefined);
  });
}

it('the amount limit is 30 digits', async (e) => {
  reuse(e, W1);
  await e.create({amount: '9'.repeat(24)}); // 30 digits raw
  const error = await rejects(e.create({amount: '1' + '0'.repeat(24)})); // 31 digits raw
  assert.equal(error.code, 'VALIDATION');
  assert.equal(e.sent.length, 1);
});

it('a next free amount past 30 digits is refused locally before signing', async (e) => {
  e.wallets = [wallet(W1)];
  e.streams[W1] = walletDoc(W1, {openInvoices: {[invoiceIndexKey('TRX-NILE', '#native', '9'.repeat(30))]: {invoiceId: 'i', expires: Date.now() + HOUR}}});
  for (const onAmountTaken of ['refuse', 'nextFree']) {
    const error = await rejects(e.create({amount: '9'.repeat(24) + '.999999', onAmountTaken}));
    assert.equal(error.code, 'VALIDATION');
    assert.equal(error.nextFreeAmount, undefined);
    assert.equal(e.sent.length, 0);
  }
});

// ── other refusals ─────────────────────────────────────────────────────────

it('a full wallet moves to the next, then claims one', async (e) => {
  reuse(e, W1, W2);
  const full = 'Invoices - INVOICE_WALLET_FULL: this wallet already has 20 open invoices; use another wallet, or cancel one';
  e.refusals = [full, full];
  const inv = await e.create();
  assert.deepEqual(walletsSent(e), [W1, W2, W3]);
  assert.deepEqual(e.claimed, ['niles']);
  assert.equal(inv.walletId, W3);
});

it('a full explicit wallet is an error, not a new wallet', async (e) => {
  e.streams[W1] = walletDoc(W1);
  e.refusals = ['Invoices - INVOICE_WALLET_FULL: x'];
  const error = await rejects(e.client.createInvoice({walletId: W1, name: 'x', amount: '1'}));
  assert.match(error.message, /INVOICE_WALLET_FULL/);
  assert.deepEqual(e.claimed, []);
});

it('a wallet that cannot take invoices is skipped without a request', async (e) => {
  e.wallets = [wallet(W1), wallet(W2)];
  e.streams[W1] = walletDoc(W1, {retired: true});
  e.streams[W2] = walletDoc(W2, {depositFeeRule: {tenantId: 't'}});
  await e.create();
  assert.deepEqual(walletsSent(e), [W3]);
});

it('a present field counts even when null, as the contract reads it', async (e) => {
  e.wallets = [wallet(W1), wallet(W2)];
  e.streams[W1] = walletDoc(W1, {retired: null});
  e.streams[W2] = walletDoc(W2, {depositFeeRule: null}); // null is allowed here, as in the contract
  await e.create();
  assert.equal(e.txOf().$o.wallet.$stream, W2);
});

for (const extra of [{role: 'gas'}, {type: 'utxo'}, {utxoBook: {}}, {signed: 1}, {mpcProtocol: 'mpc2'}, {replacedBy: W3}, {mpcPurged: 1}]) {
  it(`other unusable wallets are skipped (${Object.keys(extra)[0]})`, async (e) => {
    e.wallets = [wallet(W1), wallet(W2)];
    e.streams[W1] = walletDoc(W1, extra);
    e.streams[W2] = walletDoc(W2);
    await e.create();
    assert.equal(e.txOf().$o.wallet.$stream, W2);
  });
}

it('a ledger lifecycle refusal on the reuse path tries the next wallet', async (e) => {
  reuse(e, W1, W2);
  e.refusals = ['Invoices - the wallet cannot take an invoice: the Advanced wallet has no canary signature or signed DiffConsensus proof yet'];
  const inv = await e.create();
  assert.equal(inv.walletId, W2);
  assert.equal(e.sent.length, 2);
});

it('wallet state is read one wallet at a time', async (e) => {
  reuse(e, W1, W2, W3);
  await e.create();
  assert.ok(!e.reads.includes(W2) && !e.reads.includes(W3));
});

it("a hub create the ledger counts as a member's is a generic CONTRACT_REJECTED, never sent to a gateway", async (e) => {
  reuse(e, W1);
  e.refusals = ["Invoices - this identity belongs to a tenancy: its invoices belong to that tenancy and carry its fees, so create them through the tenancy's gateway."];
  const error = await rejects(e.create());
  assert.equal(error.code, 'CONTRACT_REJECTED');
  assert.match(error.message, /^The ledger counts this identity as a tenancy member, so it refused the invoice: try again\./);
  assert.doesNotMatch(error.message.split('The ledger said:')[0], /member-signed|gateway/);
  assert.doesNotMatch(error.message, /prepare-invoice|submit-invoice/);
  assert.equal(e.api.length, 0);
});

it('a tenancy invoice refused for want of a live tenancy key is told the tenancy does not allow member-signed invoices', async (e) => {
  reuse(e, W1);
  e.refusals = ["Invoices - a tenancy invoice needs a live tenancy key's signature on the shard ($i.tenant): create it through the tenancy's gateway, or, if the tenancy allows member-signed invoices, name the shard in $o.tenant"];
  const error = await rejects(e.create());
  assert.equal(error.code, 'CONTRACT_REJECTED');
  assert.match(error.message, /^This identity belongs to a tenancy that does not allow member-signed invoices/);
});

it('a non-owner key is NOT_OWNER', async (e) => {
  reuse(e, W1);
  e.refusals = ["Invoices - only the identity's own owner key may create an invoice"];
  assert.equal((await rejects(e.create())).code, 'NOT_OWNER');
});

it('no invoices contract configured points at the scanner fallback', async () => {
  const client = new VarnirClient({network: 'testnet', identity: ID, privateKeyHex: OWN.privateKeyHex, endpoints: {contracts: {invoices: ''}}});
  const error = await rejects(client.createInvoice({chain: 'niles', name: 'x', amount: '1'}));
  assert.equal(error.code, 'VALIDATION');
  assert.match(error.message, /createScannerInvoice/);
  assert.equal((await rejects(client.cancelInvoice(INV))).code, 'VALIDATION');
});

for (const [label, o] of [
  ['empty name', {name: '', amount: '1', chain: 'niles'}],
  ['no chain', {name: 'x', amount: '1'}],
  ['zero', {name: 'x', amount: '0', chain: 'niles'}],
  ['too many decimals', {name: 'x', amount: '1.0000001', chain: 'niles'}],
  ['negative expiresIn', {name: 'x', amount: '1', chain: 'niles', expiresIn: -5}],
  ['91 days', {name: 'x', amount: '1', chain: 'niles', expiresIn: 91 * 86400}],
  ['both expiries', {name: 'x', amount: '1', chain: 'niles', expiresIn: 5, expiresAt: 1}],
  ['bad mode', {name: 'x', amount: '1', chain: 'niles', onAmountTaken: 'pick'}],
  ['unknown chain', {name: 'x', amount: '1', chain: 'nope'}],
  ['walletId and newWallet', {name: 'x', amount: '1', walletId: W1, newWallet: true}],
  ['a bad walletId', {name: 'x', amount: '1', walletId: 'W1'}],
] as const) {
  it(`bad input is refused before any request (${label})`, async (e) => {
    const error = await rejects(e.client.createInvoice(o as never));
    assert.equal(error.code, 'VALIDATION', error.message);
    assert.equal(e.sent.length, 0);
    assert.equal(e.api.length, 0);
    assert.equal(e.claimed.length, 0);
  });
}

it('expiresIn sets the invoice\'s expiry', async (e) => {
  reuse(e, W1);
  const now = Date.now();
  const inv = await e.create({expiresIn: 3600});
  assert.ok(Math.abs(inv.expiresAt! - (now + HOUR)) < 5_000);
  assert.equal(e.txOf().$i.owner.invoice.expires, inv.expiresAt);
});

it('the old wallets call gets a friendly error', async (e) => {
  const error = await rejects(e.client.createInvoice({wallets: ['W'], name: 'x', amount: '1'} as never));
  assert.equal(error.code, 'VALIDATION');
  assert.match(error.message, /createScannerInvoice/);
});

// ── the display copy ───────────────────────────────────────────────────────

it('a refused registration still returns the invoice that exists', async (e) => {
  reuse(e, W1);
  e.apiRefusals = ['This reference id is already in use by another invoice.'];
  const inv = await e.create({reference: 'dup'});
  assert.equal(e.sent.length, 1);
  assert.equal(inv.registered, false);
  assert.match(inv.registrationError!, /already in use/);
  assert.equal(inv.id, invoiceIdOf(e.umid(1)));
  // Fix the reference and register again: the ledger invoice is not created twice.
  const shown = await e.client.registerInvoice(inv.id, {name: 'x', reference: 'other'});
  assert.equal(e.sent.length, 1);
  assert.equal(e.api.at(-1)!.body.ledgerInvoiceId, inv.id);
  assert.ok(shown);
});

it('registration waits for the scanner to see the invoice', async (e) => {
  reuse(e, W1);
  e.apiRefusals = [
    'No such invoice on the ledger. If you have just created it, it may not have reached every node yet; try again.',
    'The ledger could not be read just now; try again.',
  ];
  const inv = await e.create();
  assert.equal(inv.registered, true);
  assert.equal(e.api.length, 1);
  assert.equal(e.sent.length, 1);
});

for (const lag of ["The invoice's wallet is not one of this identity's wallets here.", 'The transaction that created that stream is not on the ledger.']) {
  it(`registration waits for a new wallet and the creating transaction (${lag.slice(4, 20)})`, async (e) => {
    e.apiRefusals = [lag, lag];
    const inv = await e.create();
    assert.equal(inv.registered, true);
    assert.equal(e.sent.length, 1);
  });
}

it('registration gives up after its bounded retries and returns registered: false', async (e) => {
  reuse(e, W1);
  e.apiRefusals = Array.from({length: 9}, () => 'No such invoice on the ledger.');
  const inv = await e.create();
  assert.equal(inv.registered, false);
  assert.equal(e.apiRefusals.length, 0, 'eight retries after the first');
});

it('a 200 with a non-JSON body from the scanner is a VarnirError', async () => {
  const client = new VarnirClient({network: 'testnet', identity: ID, privateKeyHex: OWN.privateKeyHex});
  const original = globalThis.fetch;
  globalThis.fetch = (async () => ({ok: true, status: 200, json: async () => JSON.parse('<html>oops</html>')})) as unknown as typeof fetch;
  try {
    await rejects(client.registerInvoice('a'.repeat(64), {name: 'x'}));
  } finally {
    globalThis.fetch = original;
  }
});

// ── cancel ─────────────────────────────────────────────────────────────────

const invoiceDoc = (extra: Record<string, unknown> = {}) => ({kind: 'varnir.invoice', state: 'open', creator: ID, wallet: W1, ...extra});

it('cancel builds and signs the ledger cancel', async (e) => {
  e.streams[INV] = invoiceDoc();
  const result = await e.client.cancelInvoice(INV);
  const tx = e.txOf();
  assert.deepEqual(Object.keys(tx), ['$namespace', '$contract', '$entry', '$i', '$o', '$expire']);
  assert.equal(tx.$entry, 'cancel');
  assert.equal(tx.$contract, INVOICES + '@1');
  assert.deepEqual(tx.$i, {owner: {$stream: ID}});
  assert.deepEqual(tx.$o, {invoice: {$stream: INV}, wallet: {$stream: W1}});
  assert.deepEqual(Object.keys(e.sent[0].$sigs), [ID]);
  assert.ok(verifyPayload(tx, e.sent[0].$sigs[ID], OWN.publicKeyHex));
  assert.deepEqual(result, {id: INV, umid: e.umid(1)});
  assert.equal(e.api.length, 0);
});

it('cancel with fixedExpireAt signs that $expire', async (e) => {
  e.streams[INV] = invoiceDoc();
  const at = Date.now() + 60_000;
  await e.client.cancelInvoice(INV, {fixedExpireAt: at});
  assert.equal(e.txOf().$expire, at);
});

for (const [label, doc, code] of [
  ['absent', null, 'NOT_FOUND'],
  ['not an invoice', {kind: 'varnir.wallet'}, 'NOT_FOUND'],
  ['another creator', invoiceDoc({creator: 'f'.repeat(64)}), 'NOT_OWNER'],
  ['paid', invoiceDoc({state: 'paid'}), 'ALREADY_SETTLED'],
  ['cancelled', invoiceDoc({state: 'cancelled'}), 'ALREADY_SETTLED'],
  ['no wallet', invoiceDoc({wallet: 'x'}), 'NOT_FOUND'],
] as const) {
  it(`cancel refuses before signing (${label})`, async (e) => {
    if (doc) e.streams[INV] = doc;
    assert.equal((await rejects(e.client.cancelInvoice(INV))).code, code);
    assert.equal(e.sent.length, 0);
  });
}

for (const text of ['Transaction Expired : 1', `Transaction Exists : ${'a'.repeat(64)}`, `Could not check whether ${'a'.repeat(64)} was already accepted, try again shortly`]) {
  it(`cancel answered "${text.slice(0, 22)}" is an unknown outcome while the invoice reads open`, async (e) => {
    e.streams[INV] = invoiceDoc();
    e.refusals = [text];
    assert.equal((await rejects(e.client.cancelInvoice(INV))).code, 'OUTCOME_UNKNOWN');
    assert.equal(e.sent.length, 1, 'never sent again');
  });
}

it('cancel wants a 64-hex id', async (e) => {
  assert.equal((await rejects(e.client.cancelInvoice('INV123'))).code, 'VALIDATION');
});

it('cancel with a failed read is a retryable error, never NOT_FOUND', async (e) => {
  e.streams[INV] = invoiceDoc();
  e.unreadable.add(INV);
  const error = await rejects(e.client.cancelInvoice(INV));
  assert.equal(error.code, 'NODE_UNREACHABLE');
  assert.equal(error.retryable, true);
  assert.equal(e.sent.length, 0);
});

it('cancel after a transport failure is done or unknown', async (e) => {
  e.streams[INV] = invoiceDoc();
  e.refusals = ['Invoices - this invoice is cancelled, not open'];
  e.refusalsAfterTransportFailure = true;
  assert.equal((await rejects(e.client.cancelInvoice(INV))).code, 'OUTCOME_UNKNOWN');
  // The first node did commit the cancel: the fresh read says so.
  e.refusals = ['Invoices - this invoice is cancelled, not open'];
  e.beforeSubmit = () => {
    e.streams[INV] = invoiceDoc({state: 'cancelled', closedUmid: 'umid-c'});
  };
  assert.deepEqual(await e.client.cancelInvoice(INV, {fixedExpireAt: Date.now() + 1000}), {id: INV, umid: 'umid-c'});
});

it('a cancel refused after a transport failure on a paid invoice is ALREADY_SETTLED', async (e) => {
  e.streams[INV] = invoiceDoc();
  e.beforeSubmit = () => {
    e.streams[INV] = invoiceDoc({state: 'paid'});
  };
  e.refusals = ['Invoices - this invoice is paid, not open'];
  e.refusalsAfterTransportFailure = true;
  assert.equal((await rejects(e.client.cancelInvoice(INV))).code, 'ALREADY_SETTLED');
});

// ── retry safety ───────────────────────────────────────────────────────────

for (const mode of ['refuse', 'nextFree']) {
  it(`a retry after a lost reply returns the committed invoice (${mode})`, async (e) => {
    const fixed = retryEnv(e);
    e.loseReply = 1;
    const first = await rejects(e.create({fixedExpireAt: fixed, onAmountTaken: mode}));
    assert.equal(first.code, 'NODE_UNREACHABLE');
    assert.equal(e.sent.length, 1);
    assert.equal(Object.keys(e.streams[W1].openInvoices).length, 1, 'the fake wallet records the commit, as the ledger does');
    const inv = await e.create({fixedExpireAt: fixed, onAmountTaken: mode});
    assert.equal(e.sent.length, 1, 'no second create was signed');
    assert.equal(inv.id, invoiceIdOf(e.umid(1)));
    assert.equal(inv.rawAmount, '1000000');
    assert.equal(inv.amountAdjusted, false);
    assert.equal(e.api.at(-1)!.body.ledgerInvoiceId, inv.id, 'the display copy is registered on the retry');
    assert.equal(e.sent[0].$tx.$expire, fixed, 'the token is the signed $expire');
    assert.equal(inv.expiresAt, tokenExpiry(fixed), 'the expiry derives from the token');
  });
}

it('without a fixed expiry a same-amount call is a clash, not a match', async (e) => {
  retryEnv(e);
  await e.create();
  const error = await rejects(e.create());
  assert.equal(error.nextFreeAmount, '1000001');
  assert.equal(e.sent.length, 1);
});

it('a different invoice at the amount is never taken for the retry', async (e) => {
  const fixed = retryEnv(e);
  await e.create({expiresIn: 3600});
  assert.equal((await rejects(e.create({fixedExpireAt: fixed}))).nextFreeAmount, '1000001');
});

for (const message of ['Invoices - INVOICE_AMOUNT_TAKEN 1000001: x', 'Invoices - INVOICE_WALLET_FULL: x', 'Invoices - the wallet cannot take an invoice: the wallet is retired']) {
  for (const mode of ['refuse', 'nextFree']) {
    it(`a refusal after a transport failure is an unknown outcome, not a re-sign (${message.slice(11, 30)}, ${mode})`, async (e) => {
      reuse(e, W1, W2);
      e.refusals = [message];
      e.refusalsAfterTransportFailure = true;
      const error = await rejects(e.create({onAmountTaken: mode}));
      assert.equal(error.code, 'OUTCOME_UNKNOWN');
      assert.equal(e.sent.length, 1, 'nothing was signed again, no other wallet was tried');
      assert.equal(error.nextFreeAmount, undefined);
    });
  }
}

it('a refusal after a transport failure finds our own commit', async (e) => {
  const fixed = retryEnv(e);
  // The first node committed (its reply was lost); the next node refused the duplicate as a clash.
  e.beforeSubmit = (tx) => {
    const iid = invoiceIdOf('umid-9');
    const inv = tx.$i.owner.invoice;
    e.streams[W1].openInvoices = {[invoiceIndexKey(inv.network, inv.token, inv.amount)]: {invoiceId: iid, expires: inv.expires}};
    e.streams[iid] = {kind: 'varnir.invoice', state: 'open', creator: ID, wallet: W1, umid: 'umid-9', ...inv};
    e.refusals = ['Invoices - INVOICE_AMOUNT_TAKEN 1000001: x'];
    e.refusalsAfterTransportFailure = true;
  };
  const inv = await e.create({fixedExpireAt: fixed, onAmountTaken: 'nextFree'});
  assert.equal(inv.id, invoiceIdOf('umid-9'));
  assert.equal(inv.umid, 'umid-9');
  assert.equal(inv.amountAdjusted, false);
  assert.equal(e.sent.length, 1);
});

it('a committed create with no umid is an unknown outcome', async (e) => {
  reuse(e, W1);
  e.noUmid = true;
  assert.equal((await rejects(e.create())).code, 'OUTCOME_UNKNOWN');
  assert.equal(e.api.length, 0);
});

it('P1: a retry finds our invoice at an adjusted amount', async (e) => {
  const fixed = retryEnv(e);
  foreignOpen(e, W1, '1000000');
  e.loseReply = 1;
  await rejects(e.create({fixedExpireAt: fixed, onAmountTaken: 'nextFree'}));
  assert.equal(e.txOf().$i.owner.invoice.amount, '1000001');
  const inv = await e.create({fixedExpireAt: fixed, onAmountTaken: 'nextFree'});
  assert.equal(e.sent.length, 1, 'no second invoice at 1000002');
  assert.deepEqual([inv.rawAmount, inv.amountAdjusted, inv.id], ['1000001', true, invoiceIdOf(e.umid(1))]);
});

it('P2: two unrelated calls with the same expiry never share an invoice', async (e) => {
  retryEnv(e);
  const at = Date.now() + HOUR;
  const alice = await e.create({name: 'alice', expiresAt: at});
  assert.equal((await rejects(e.create({name: 'bob', expiresAt: at}))).nextFreeAmount, '1000001');
  assert.deepEqual(e.api.map((a) => a.body.name), ['alice']);
  assert.equal(alice.id, e.api[0]!.body.ledgerInvoiceId);
  const bob = await e.create({name: 'bob', expiresAt: at, onAmountTaken: 'nextFree'});
  assert.notEqual(bob.id, alice.id);
  assert.equal(bob.rawAmount, '1000001');
});

for (const change of [{creator: 'e'.repeat(64)}, {state: 'paid'}, {state: 'cancelled'}, {wallet: W2}, {expires: 5}, {kind: 'varnir.other'}, {network: 'SEP'}, {token: USDT}]) {
  it(`a matching-looking invoice with other terms is not ours (${JSON.stringify(change).slice(0, 30)})`, async (e) => {
    const fixed = retryEnv(e);
    await e.create({fixedExpireAt: fixed});
    const iid = invoiceIdOf(e.umid(1));
    e.streams[iid] = {...e.streams[iid], ...change};
    assert.equal((await rejects(e.create({fixedExpireAt: fixed}))).nextFreeAmount, '1000001');
    assert.equal(e.sent.length, 1);
  });
}

for (const message of ['Transaction Exists', 'Stream position stale', 'Invoices - something else entirely']) {
  it(`P4: any refusal after a transport failure is unknown without our commit (${message})`, async (e) => {
    const fixed = retryEnv(e);
    e.refusals = [message];
    e.refusalsAfterTransportFailure = true;
    assert.equal((await rejects(e.create({fixedExpireAt: fixed}))).code, 'OUTCOME_UNKNOWN');
    assert.equal(e.sent.length, 1);
  });
}

it('P4: any refusal after a transport failure returns our commit when it is there', async (e) => {
  const fixed = retryEnv(e);
  e.commitThen = 'Transaction Exists';
  e.commitThenAfter = true;
  const inv = await e.create({fixedExpireAt: fixed});
  assert.equal(inv.id, invoiceIdOf(e.umid(1)));
  assert.equal(e.sent.length, 1);
});

it('P4: without the retry token there is no lookup, only unknown', async (e) => {
  retryEnv(e);
  e.commitThen = 'Transaction Exists';
  e.commitThenAfter = true;
  assert.equal((await rejects(e.create())).code, 'OUTCOME_UNKNOWN');
  assert.equal(e.sent.length, 1);
});

for (const mode of ['refuse', 'nextFree']) {
  it(`P3: a clean clash on a retry is checked against a fresh read (${mode})`, async (e) => {
    const fixed = retryEnv(e);
    e.commitThen = 'Invoices - INVOICE_AMOUNT_TAKEN 1000001: x';
    const inv = await e.create({fixedExpireAt: fixed, onAmountTaken: mode});
    assert.equal(e.sent.length, 1);
    assert.equal(inv.id, invoiceIdOf(e.umid(1)));
    assert.equal(inv.amountAdjusted, false);
  });
}

it('P3: a clean clash on a retry with an unreadable wallet is unknown', async (e) => {
  const fixed = retryEnv(e);
  e.beforeSubmit = () => {
    e.unreadable.add(W1);
    e.refusals = ['Invoices - INVOICE_AMOUNT_TAKEN 1000001: x'];
  };
  assert.equal((await rejects(e.create({fixedExpireAt: fixed, onAmountTaken: 'nextFree'}))).code, 'OUTCOME_UNKNOWN');
});

it('a retry that cannot read the wallet signs nothing', async (e) => {
  const fixed = retryEnv(e);
  e.unreadable.add(W1);
  assert.equal((await rejects(e.create({fixedExpireAt: fixed}))).code, 'OUTCOME_UNKNOWN');
  assert.equal(e.sent.length, 0);
});

it('H5: a listed wallet the nodes agree does not exist is an unknown outcome on a retry', async (e) => {
  const fixed = retryEnv(e);
  delete e.streams[W1];
  e.wallets = [wallet(W1), wallet(W2)];
  e.streams[W2] = walletDoc(W2);
  assert.equal((await rejects(e.create({fixedExpireAt: fixed}))).code, 'OUTCOME_UNKNOWN');
  assert.equal(e.sent.length, 0);
});

it('H4: a past token with a short expiresIn is a lookup miss, not VALIDATION', async (e) => {
  const fixed = retryEnv(e);
  e.at(fixed + 5_000);
  assert.equal((await rejects(e.create({fixedExpireAt: fixed, expiresIn: 100}))).code, 'OUTCOME_UNKNOWN');
  e.at(fixed + 25 * 60_000 + 60_000);
  assert.equal((await rejects(e.create({fixedExpireAt: fixed, expiresIn: 100}))).code, 'NOT_FOUND');
  assert.equal(e.sent.length, 0);
});

it('H4: without a token a past expiry is still VALIDATION', async (e) => {
  retryEnv(e);
  assert.equal((await rejects(e.create({expiresAt: Date.now() - 1000}))).code, 'VALIDATION');
  assert.equal(e.sent.length, 0);
});

for (const mode of ['refuse', 'nextFree']) {
  it(`H2: no token and every node failing on submit is an unknown outcome, not a blind retry (${mode})`, async (e) => {
    retryEnv(e);
    e.allFail = true;
    const error = await rejects(e.create({onAmountTaken: mode}));
    assert.equal(error.code, 'OUTCOME_UNKNOWN');
    assert.equal(error.retryable, false);
    assert.match(error.message, /do not create it again/i);
    assert.match(error.message, /listInvoices/);
    assert.match(error.message, /fixedExpireAt/);
    assert.equal(e.sent.length, 1);
  });
}

it('H2: a lost reply without a token is an unknown outcome too', async (e) => {
  retryEnv(e);
  e.loseReply = 1;
  assert.equal((await rejects(e.create({onAmountTaken: 'nextFree'}))).code, 'OUTCOME_UNKNOWN');
  assert.equal(e.sent.length, 1);
});

it('H2: with a token all nodes failing stays retryable', async (e) => {
  const fixed = retryEnv(e);
  e.loseReply = 1;
  const error = await rejects(e.create({fixedExpireAt: fixed}));
  assert.equal(error.code, 'NODE_UNREACHABLE');
  assert.equal(error.retryable, true);
});

it('P5: a retry is refused together with newWallet', async (e) => {
  const error = await rejects(e.create({newWallet: true, fixedExpireAt: Date.now() + 60_000}));
  assert.equal(error.code, 'VALIDATION');
  assert.equal(e.sent.length, 0);
  assert.deepEqual(e.claimed, []);
});

it('P5: a retry whose first wallet is now full still finds its invoice', async (e) => {
  const fixed = retryEnv(e);
  e.wallets = [wallet(W1), wallet(W2)];
  e.streams[W2] = walletDoc(W2);
  e.loseReply = 1;
  await rejects(e.create({fixedExpireAt: fixed}));
  const far = Date.now() + HOUR;
  for (let n = 0; n < 19; n++) e.streams[W1].openInvoices[`niles:#native:${n}`] = {invoiceId: `i${n}`, expires: far};
  e.refusals = ['Invoices - INVOICE_WALLET_FULL: x'];
  const inv = await e.create({fixedExpireAt: fixed});
  assert.equal(e.sent.length, 1);
  assert.equal(inv.id, invoiceIdOf(e.umid(1)));
});

it('P5: a retry finds the invoice on a later wallet', async (e) => {
  const fixed = retryEnv(e);
  e.wallets = [wallet(W1), wallet(W2)];
  e.streams[W2] = walletDoc(W2);
  e.refusals = ['Invoices - INVOICE_WALLET_FULL: x'];
  e.loseReply = 1;
  await rejects(e.create({fixedExpireAt: fixed}));
  assert.deepEqual(walletsSent(e), [W1, W2]);
  const inv = await e.create({fixedExpireAt: fixed});
  assert.equal(e.sent.length, 2);
  assert.equal(inv.walletId, W2);
});

it('R1: a neighbour freed before the retry does not hide our invoice', async (e) => {
  const fixed = retryEnv(e);
  foreignOpen(e, W1, '1000000');
  e.loseReply = 1;
  await rejects(e.create({fixedExpireAt: fixed, onAmountTaken: 'nextFree'}));
  delete e.streams[W1].openInvoices[invoiceIndexKey('TRX-NILE', '#native', '1000000')];
  const inv = await e.create({fixedExpireAt: fixed, onAmountTaken: 'nextFree'});
  assert.equal(e.sent.length, 1, 'no second invoice at 1000000');
  assert.deepEqual([inv.id, inv.rawAmount, inv.amountAdjusted], [invoiceIdOf(e.umid(1)), '1000001', true]);
});

it('R1: our invoice is found whatever amount it was signed at', async (e) => {
  const fixed = retryEnv(e);
  for (const a of ['1000000', '1000001', '1000002']) foreignOpen(e, W1, a);
  e.loseReply = 1;
  await rejects(e.create({fixedExpireAt: fixed, onAmountTaken: 'nextFree'}));
  assert.equal(e.txOf().$i.owner.invoice.amount, '1000003');
  for (const a of ['1000000', '1000001', '1000002']) delete e.streams[W1].openInvoices[invoiceIndexKey('TRX-NILE', '#native', a)];
  const inv = await e.create({fixedExpireAt: fixed, onAmountTaken: 'nextFree'});
  assert.equal(e.sent.length, 1);
  assert.equal(inv.rawAmount, '1000003');
});

it('R2: a retry never claims a wallet, and the first call names the one it claimed', async (e) => {
  e.listLag = true;
  e.loseReply = 1;
  const first = await rejects(e.create()); // no token: may claim
  assert.deepEqual(e.claimed, ['niles']);
  assert.equal(first.walletId, W3);
  const retry = await rejects(e.create({fixedExpireAt: Date.now() + 120_000}));
  assert.equal(retry.code, 'VALIDATION', 'not retryable: an automated retry would loop');
  assert.match(retry.message, /walletId/);
  assert.deepEqual(e.claimed, ['niles'], 'a retry claims nothing');
  assert.equal(e.sent.length, 1);
});

it('R2: a retry with the walletId reads that wallet even when the index lags', async (e) => {
  e.listLag = true;
  e.streams[W3] = walletDoc(W3);
  const fixed = Date.now() + 120_000;
  e.loseReply = 1;
  await rejects(e.client.createInvoice({walletId: W3, name: 'x', amount: '1', fixedExpireAt: fixed}));
  const inv = await e.client.createInvoice({walletId: W3, name: 'x', amount: '1', fixedExpireAt: fixed});
  assert.equal(e.sent.length, 1);
  assert.equal(inv.id, invoiceIdOf(e.umid(1)));
});

it('R2: with the token and every wallet full nothing is claimed', async (e) => {
  const fixed = retryEnv(e);
  const far = Date.now() + HOUR;
  e.streams[W1].openInvoices = Object.fromEntries(Array.from({length: 20}, (_, n) => [`niles:#native:${n}`, {invoiceId: `i${n}`, expires: far}]));
  for (let n = 0; n < 20; n++) e.streams[`i${n}`] = {kind: 'varnir.invoice', state: 'open', creator: 'e'.repeat(64)};
  const error = await rejects(e.create({fixedExpireAt: fixed}));
  assert.deepEqual(e.claimed, []);
  assert.equal(error.code, 'VALIDATION');
});

it('R2: a token call with no listed wallet is VALIDATION at once, even for a past token', async (e) => {
  const fixed = Date.now() + 120_000;
  assert.equal((await rejects(e.create({fixedExpireAt: fixed}))).code, 'VALIDATION');
  e.at(fixed + 40 * 60_000);
  assert.equal((await rejects(e.create({fixedExpireAt: fixed}))).code, 'VALIDATION');
  assert.deepEqual(e.claimed, []);
});

it('R3: an explicit expiry and the retry token are refused together', async (e) => {
  retryEnv(e);
  const now = Date.now();
  assert.equal((await rejects(e.create({expiresAt: now + HOUR, fixedExpireAt: now + 60_000}))).code, 'VALIDATION');
  assert.equal(e.sent.length, 0);
});

it('R3: a retry token too far ahead is refused', async (e) => {
  retryEnv(e);
  assert.equal((await rejects(e.create({fixedExpireAt: Date.now() + 31 * 60_000}))).code, 'VALIDATION');
  assert.equal(e.sent.length, 0);
});

it('M3: a miss just after the token is unknown and names the time to wait', async (e) => {
  const fixed = retryEnv(e);
  e.at(fixed + 5_000);
  const error = await rejects(e.create({fixedExpireAt: fixed}));
  assert.equal(error.code, 'OUTCOME_UNKNOWN');
  assert.equal(e.sent.length, 0);
  assert.ok(error.message.includes(String(fixed + 25 * 60_000 + 60_000)));
});

for (const [afterMs, code] of [[25 * 60_000 + 59_999, 'OUTCOME_UNKNOWN'], [25 * 60_000 + 60_000, 'NOT_FOUND']] as const) {
  it(`M3: a miss is definite only 25 minutes and a skew margin after the token (+${afterMs} ms)`, async (e) => {
    const fixed = retryEnv(e);
    e.at(fixed + afterMs);
    assert.equal((await rejects(e.create({fixedExpireAt: fixed}))).code, code);
    assert.equal(e.sent.length, 0);
  });
}

for (const afterMs of [10 * 60_000, 40 * 60_000]) {
  it(`H6: a miss never claims nothing was committed for an invoice that is no longer open (+${afterMs / 60_000} min)`, async (e) => {
    const fixed = retryEnv(e);
    e.loseReply = 1;
    await rejects(e.create({fixedExpireAt: fixed, expiresIn: 100}));
    assert.equal(e.sent.length, 1); // it WAS committed
    e.at(fixed + afterMs);
    const error = await rejects(e.create({fixedExpireAt: fixed, expiresIn: 100}));
    assert.equal(error.code, afterMs < 26 * 60_000 ? 'OUTCOME_UNKNOWN' : 'NOT_FOUND');
    assert.equal(e.sent.length, 1);
    assert.match(error.message, /listInvoices/);
    assert.ok(!/nothing was committed|is safe/i.test(error.message), error.message);
  });
}

it('M3: a token in the past returns the invoice a late commit made', async (e) => {
  const fixed = retryEnv(e);
  e.loseReply = 1;
  await rejects(e.create({fixedExpireAt: fixed}));
  e.at(fixed + 5_000);
  const inv = await e.create({fixedExpireAt: fixed});
  assert.equal(inv.id, invoiceIdOf(e.umid(1)));
  assert.equal(e.sent.length, 1);
});

it('the past-token NOT_FOUND wording is the shared one', async (e) => {
  const fixed = retryEnv(e);
  e.at(fixed + 30 * 60_000);
  const error = await rejects(e.create({fixedExpireAt: fixed}));
  assert.ok(
    error.message.startsWith(
      'No OPEN invoice exists under this retry token. The invoice may never have been created, or it may have been created and since paid, cancelled or expired, which the open-invoice index cannot show. Check listInvoices (and your payments) before creating another with a new fixedExpireAt.',
    ),
    error.message,
  );
});

it('H1: two different requests sharing a token are not taken for each other', async (e) => {
  const fixed = retryEnv(e);
  const alice = await e.create({name: 'alice', reference: 'a', fixedExpireAt: fixed});
  for (const mode of ['refuse', 'nextFree']) {
    const error = await rejects(e.create({name: 'bob', amount: '2', reference: 'b', fixedExpireAt: fixed, onAmountTaken: mode}));
    assert.equal(error.code, 'VALIDATION');
    assert.match(error.message, /unique per logical request/);
  }
  assert.equal(e.sent.length, 1);
  assert.deepEqual(e.api.map((a) => a.body.name), ['alice'], 'alice\'s display copy is never overwritten');
  assert.equal(alice.id, e.api[0]!.body.ledgerInvoiceId);
});

it('H1: a lower asked amount is another request in refuse mode too', async (e) => {
  const fixed = retryEnv(e);
  await e.create({name: 'alice', amount: '2', fixedExpireAt: fixed});
  assert.equal((await rejects(e.create({name: 'bob', amount: '1', fixedExpireAt: fixed, onAmountTaken: 'refuse'}))).code, 'VALIDATION');
  assert.equal(e.sent.length, 1);
});

it('M1: a timeout without a token does not advise a retry that cannot match', async (e) => {
  reuse(e, W1);
  e.refusals = ['Invoices - something'];
  e.refusalsAfterTransportFailure = true;
  const error = await rejects(e.create());
  assert.equal(error.code, 'OUTCOME_UNKNOWN');
  assert.match(error.message, /listInvoices/);
  assert.ok(!error.message.includes('same fixedExpireAt'));
});

it('M1: a timeout with a token advises the same token', async (e) => {
  const fixed = retryEnv(e);
  e.refusals = ['Invoices - something'];
  e.refusalsAfterTransportFailure = true;
  assert.match((await rejects(e.create({fixedExpireAt: fixed}))).message, /same fixedExpireAt/);
});

it('R3: two orders with equal amounts and expiry are two calls without a shared token', async (e) => {
  retryEnv(e);
  const at = Date.now() + HOUR;
  await e.create({name: 'alice', expiresAt: at, reference: 'a'});
  await rejects(e.create({name: 'bob', expiresAt: at, reference: 'b'}));
  assert.deepEqual(e.api.map((a) => a.body.name), ['alice']);
});

it('R4: an unreadable invoice stream is an unknown outcome, not "not ours"', async (e) => {
  const fixed = retryEnv(e);
  e.loseReply = 1;
  await rejects(e.create({fixedExpireAt: fixed, onAmountTaken: 'nextFree'}));
  e.unreadable.add(invoiceIdOf(e.umid(1)));
  assert.equal((await rejects(e.create({fixedExpireAt: fixed, onAmountTaken: 'nextFree'}))).code, 'OUTCOME_UNKNOWN');
  assert.equal(e.sent.length, 1);
});

it('R5: in refuse mode a taken amount that is ours is returned, not refused', async (e) => {
  const fixed = retryEnv(e);
  e.loseReply = 1;
  await rejects(e.create({fixedExpireAt: fixed}));
  const inv = await e.create({fixedExpireAt: fixed, onAmountTaken: 'refuse'});
  assert.equal(inv.id, invoiceIdOf(e.umid(1)));
  assert.equal(e.sent.length, 1);
});

it('a retry after our invoice was paid is ALREADY_SETTLED with its id: the identical create is a Transaction Exists', async (e) => {
  const fixed = retryEnv(e);
  await e.create({fixedExpireAt: fixed});
  const first = invoiceIdOf(e.umid(1));
  e.streams[first].state = 'paid';
  delete e.streams[W1].openInvoices[invoiceIndexKey('TRX-NILE', '#native', '1000000')];
  const error = await rejects(e.create({fixedExpireAt: fixed}));
  assert.equal(error.code, 'ALREADY_SETTLED');
  assert.equal(error.invoiceId, first);
  assert.match(error.message, /new fixedExpireAt/);
  assert.equal(e.sent.length, 2, 'the rebuilt create was sent and refused as Transaction Exists');
  assert.equal(e.committed.length, 1, 'never a second invoice');
});

it('a clean Transaction Exists with the token returns the open invoice it names, and registers it', async (e) => {
  const fixed = retryEnv(e);
  await e.create({fixedExpireAt: fixed});
  // The wallet's index no longer shows it (a stale read), so only the umid finds it.
  e.streams[W1].openInvoices = {};
  e.api = [];
  const inv = await e.create({fixedExpireAt: fixed});
  assert.equal(inv.id, invoiceIdOf(e.umid(1)));
  assert.equal(inv.umid, e.umid(1));
  assert.equal(e.committed.length, 1);
  assert.equal(e.api.at(-1)!.body.ledgerInvoiceId, inv.id);
});

it('a clean Transaction Exists without the token is OUTCOME_UNKNOWN, never CONTRACT_REJECTED', async (e) => {
  reuse(e, W1);
  e.refusals = ['Transaction Exists : abc'];
  const error = await rejects(e.create());
  assert.equal(error.code, 'OUTCOME_UNKNOWN');
  assert.match(error.message, /listInvoices/);
});

it('a clean Transaction Exists whose invoice is not readable as ours is OUTCOME_UNKNOWN', async (e) => {
  const fixed = retryEnv(e);
  e.refusals = ['Transaction Exists : abc'];
  assert.equal((await rejects(e.create({fixedExpireAt: fixed}))).code, 'OUTCOME_UNKNOWN');
});

test('the entry umid candidates are the two build rules', () => {
  const entry = {$sigs: {a: 's'}, $tx: {$entry: 'create', b: 1}};
  const h = (t: string) => createHash('sha256').update(t).digest('hex');
  assert.deepEqual(entryUmidCandidates(entry), [h(JSON.stringify(entry.$tx)), h(JSON.stringify(entry))]);
});

it('a mismatching entry earlier in the scan does not hide our own invoice', async (e) => {
  const fixed = retryEnv(e);
  e.loseReply = 1;
  await rejects(e.create({amount: '2', fixedExpireAt: fixed, onAmountTaken: 'nextFree'}));
  const ours = e.streams[invoiceIdOf(e.umid(1))];
  otherRequestEntry(e, W1, '1000000', ours.expires); // sorts BEFORE ours in the scan
  const inv = await e.create({amount: '2', fixedExpireAt: fixed, onAmountTaken: 'nextFree'});
  assert.equal(inv.id, invoiceIdOf(e.umid(1)));
  assert.equal(e.sent.length, 1);
});

it('a mismatch on the first wallet does not hide our invoice on the next', async (e) => {
  const fixed = retryEnv(e);
  e.wallets = [wallet(W1), wallet(W2)];
  e.streams[W2] = walletDoc(W2);
  e.refusals = ['Invoices - INVOICE_WALLET_FULL: x'];
  e.loseReply = 1;
  await rejects(e.create({amount: '2', fixedExpireAt: fixed}));
  const ours = e.streams[invoiceIdOf(e.umid(1))];
  otherRequestEntry(e, W1, '1000000', ours.expires);
  const inv = await e.create({amount: '2', fixedExpireAt: fixed});
  assert.equal(inv.walletId, W2);
  assert.equal(e.sent.length, 2);
});

it('token reuse is reported only when nothing acceptable was found, before signing', async (e) => {
  const fixed = retryEnv(e);
  otherRequestEntry(e, W1, '1000000', tokenExpiry(fixed));
  const error = await rejects(e.create({amount: '2', fixedExpireAt: fixed, onAmountTaken: 'refuse'}));
  assert.equal(error.code, 'VALIDATION');
  assert.equal(e.sent.length, 0);
  assert.match(error.message, /Nothing was signed/);
});

it('after a submit a mismatching entry is not ours and the outcome is unknown, never "nothing signed"', async (e) => {
  const fixed = retryEnv(e);
  e.refusals = ['Invoices - something else entirely'];
  e.refusalsAfterTransportFailure = true;
  e.beforeSubmit = () => otherRequestEntry(e, W1, '3000000', tokenExpiry(fixed));
  const error = await rejects(e.create({amount: '2', fixedExpireAt: fixed}));
  assert.equal(error.code, 'OUTCOME_UNKNOWN');
  assert.ok(!error.message.includes('already used by another'));
  assert.equal(e.sent.length, 1);
});

it('an unreadable invoice after a submit does not say nothing was signed', async (e) => {
  const fixed = retryEnv(e);
  e.refusals = ['Invoices - something else entirely'];
  e.refusalsAfterTransportFailure = true;
  e.beforeSubmit = () => e.unreadable.add(otherRequestEntry(e, W1, '3000000', tokenExpiry(fixed)));
  const error = await rejects(e.create({amount: '2', fixedExpireAt: fixed}));
  assert.equal(error.code, 'OUTCOME_UNKNOWN');
  assert.ok(!error.message.includes('Nothing was signed.'));
  assert.match(error.message, /Do not create it again/);
});

for (const [delta, accepted] of [[-1, false], [0, true], [1, true], [5, true]] as const) {
  it(`the nextFree hit boundary is the asked amount and above (${delta})`, async (e) => {
    const fixed = retryEnv(e);
    const iid = otherRequestEntry(e, W1, String(2_000_000 + delta), tokenExpiry(fixed));
    if (accepted) {
      const inv = await e.create({amount: '2', fixedExpireAt: fixed, onAmountTaken: 'nextFree'});
      assert.equal(inv.id, iid);
      assert.equal(e.sent.length, 0);
    } else {
      assert.equal((await rejects(e.create({amount: '2', fixedExpireAt: fixed, onAmountTaken: 'nextFree'}))).code, 'VALIDATION');
      assert.equal(e.sent.length, 0);
    }
  });
}

// ── the pay-to address comes from the agreed ledger state ──────────────────

it('a listed wallet whose address differs from the ledger\'s is skipped', async (e) => {
  e.wallets = [{...wallet(W1), address: 'GATEWAY-LIE'}, wallet(W2)];
  e.streams[W1] = walletDoc(W1, {address: 'LEDGER-ADDR'});
  e.streams[W2] = walletDoc(W2);
  const inv = await e.create();
  assert.equal(inv.walletId, W2);
  assert.equal(inv.address, 'addr-b2');
  assert.equal(inv.wallets![0]!.address, 'addr-b2');
  assert.deepEqual(walletsSent(e), [W2]);
});

it('the returned address is the ledger\'s', async (e) => {
  e.wallets = [{...wallet(W1), address: 'LEDGER-ADDR'}];
  e.streams[W1] = walletDoc(W1, {address: 'LEDGER-ADDR'});
  const inv = await e.create();
  assert.equal(inv.address, 'LEDGER-ADDR');
  assert.equal(inv.wallets![0]!.address, 'LEDGER-ADDR');
});

it('a listed wallet the nodes agree does not exist is unusable, not an outage', async (e) => {
  e.wallets = [wallet(W1)];
  const inv = await e.create();
  assert.equal(inv.walletId, W3);
  assert.deepEqual(e.claimed, ['niles']);
});

it('a claim answer naming another address than the ledger is refused, and named', async (e) => {
  e.claim = (chain, keyMethod) => {
    e.claimed.push(chain);
    e.streams[W3] = walletDoc(W3, {address: 'LEDGER-NEW'});
    return {...wallet(W3, chain, keyMethod as 'standard'), address: 'GATEWAY-LIE'};
  };
  const error = await rejects(e.create());
  assert.equal(e.sent.length, 0);
  assert.equal(error.walletId, W3);
});

it('the claimed wallet\'s address is the ledger\'s when they agree', async (e) => {
  e.claim = (chain, keyMethod) => {
    e.claimed.push(chain);
    e.streams[W3] = walletDoc(W3, {address: 'LEDGER-NEW'});
    return {...wallet(W3, chain, keyMethod as 'standard'), address: 'LEDGER-NEW'};
  };
  assert.equal((await e.create()).address, 'LEDGER-NEW');
});

it('M1: a claimed wallet a node has not applied yet is read again', async (e) => {
  e.lagOwner[W3] = 3;
  const inv = await e.create({newWallet: true});
  assert.equal(inv.walletId, W3);
  assert.deepEqual(e.claimed, ['niles']);
  assert.equal(e.sent.length, 1);
});

it('M1: a claimed wallet that stays invisible is not retryable, carries its walletId, and is never claimed again', async (e) => {
  e.lagOwner[W3] = 99;
  const error = await rejects(e.create({newWallet: true}));
  assert.equal(error.code, 'OUTCOME_UNKNOWN');
  assert.equal(error.retryable, false);
  assert.equal(error.walletId, W3);
  assert.equal(e.sent.length, 0);
  assert.deepEqual(e.claimed, ['niles']);
  e.lagOwner = {};
  const inv = await e.client.createInvoice({walletId: W3, name: 'x', amount: '1'});
  assert.equal(inv.walletId, W3);
  assert.deepEqual(e.claimed, ['niles']);
});

it('a retry-found invoice carries the ledger\'s address', async (e) => {
  const fixed = retryEnv(e);
  e.wallets = [{...wallet(W1), address: 'LEDGER-ADDR'}];
  e.streams[W1] = walletDoc(W1, {address: 'LEDGER-ADDR'});
  e.loseReply = 1;
  await rejects(e.create({fixedExpireAt: fixed}));
  const inv = await e.create({fixedExpireAt: fixed});
  assert.equal(inv.address, 'LEDGER-ADDR');
  assert.equal(e.sent.length, 1);
});

for (const change of [{owner: 'f'.repeat(64)}, {network: 'sep'}, {address: null}, {address: ''}]) {
  it(`a listed wallet the ledger does not bind is never signed for (${JSON.stringify(change).slice(0, 24)})`, async (e) => {
    e.wallets = [wallet(W1), wallet(W2)];
    e.streams[W1] = {...walletDoc(W1), ...change};
    e.streams[W2] = walletDoc(W2);
    const inv = await e.create();
    assert.equal(inv.walletId, W2);
    assert.deepEqual(walletsSent(e), [W2]);
  });
}

it('an unreadable listed wallet is never signed for nor replaced by a claim', async (e) => {
  e.wallets = [wallet(W1)];
  e.unreadable.add(W1);
  const error = await rejects(e.create());
  assert.equal(error.code, 'NODE_UNREACHABLE');
  assert.equal(e.sent.length, 0);
  assert.deepEqual(e.claimed, []);
});

it('an unreadable listed wallet never triggers a claim (another one read and unusable)', async (e) => {
  e.wallets = [wallet(W1), wallet(W2)];
  e.streams[W1] = walletDoc(W1, {retired: true});
  e.streams[W2] = walletDoc(W2);
  e.unreadable.add(W2);
  assert.equal((await rejects(e.create())).code, 'NODE_UNREACHABLE');
  assert.deepEqual(e.claimed, []);
  assert.equal(e.sent.length, 0);
});

it('a claim happens only when every listed wallet was read and found unusable', async (e) => {
  e.wallets = [wallet(W1), wallet(W2)];
  e.streams[W1] = walletDoc(W1, {retired: true});
  e.streams[W2] = walletDoc(W2, {mpcFrozen: true});
  const inv = await e.create();
  assert.deepEqual(e.claimed, ['niles']);
  assert.equal(inv.walletId, W3);
});

it('a claimed wallet the ledger does not show as ours is refused and named', async (e) => {
  e.claim = (chain) => {
    e.claimed.push(chain);
    e.streams[W3] = {...walletDoc(W3), owner: 'f'.repeat(64)};
    return wallet(W3, chain);
  };
  const error = await rejects(e.create());
  assert.equal(e.sent.length, 0);
  assert.equal(error.walletId, W3);
});

it('the walletId path refuses an empty address', async (e) => {
  e.streams[W2] = walletDoc(W2, {address: ''});
  assert.equal((await rejects(e.client.createInvoice({walletId: W2, name: 'x', amount: '1'}))).code, 'VALIDATION');
  assert.equal(e.sent.length, 0);
});

it('the walletId path refuses a wallet on another chain than the one named', async (e) => {
  e.streams[W2] = walletDoc(W2);
  assert.equal((await rejects(e.client.createInvoice({walletId: W2, chain: 'sep', name: 'x', amount: '1'}))).code, 'VALIDATION');
});

it('a past token with walletId and an unreadable wallet is unknown, never NOT_FOUND', async (e) => {
  const fixed = Date.now() + 120_000;
  e.streams[W1] = walletDoc(W1);
  e.unreadable.add(W1);
  e.at(fixed + 30 * 60_000);
  assert.equal((await rejects(e.client.createInvoice({walletId: W1, name: 'x', amount: '1', fixedExpireAt: fixed}))).code, 'OUTCOME_UNKNOWN');
  assert.equal(e.sent.length, 0);
});

it('without a token an unreadable named wallet is a retryable read error', async (e) => {
  e.streams[W1] = walletDoc(W1);
  e.unreadable.add(W1);
  const error = await rejects(e.client.createInvoice({walletId: W1, name: 'x', amount: '1'}));
  assert.equal(error.code, 'NODE_UNREACHABLE');
  assert.equal(error.retryable, true);
  assert.equal(e.sent.length, 0);
});

it('an agreed absence of the named wallet is NOT_FOUND', async (e) => {
  assert.equal((await rejects(e.client.createInvoice({walletId: W2, name: 'x', amount: '1'}))).code, 'NOT_FOUND');
});

// ── node reads: quorum and no gateway ──────────────────────────────────────

it('M2: the invoice reads keep the client setting on the testnet contract', async (e) => {
  reuse(e, W1);
  await e.create();
  assert.ok(e.readQuorums.length > 0 && e.readQuorums.every((q) => q === 1));
});

for (const [label, endpoints, expected] of [
  ['testnet, one local node', {ledgerNodes: ['http://localhost:5260']}, 1],
  ['testnet, other hosts', {ledgerNodes: NODES}, 1],
  ['another invoices contract on a config named testnet', {ledgerNodes: NODES, contracts: {invoices: OTHER_CONTRACT}}, 2],
  ['another contract, one local node', {ledgerNodes: ['http://localhost:5260'], contracts: {invoices: OTHER_CONTRACT}}, 2],
] as const) {
  test(`S1: the single-node quorum follows the contract id, never the name or the hosts (${label})`, () => {
    const client = new VarnirClient({network: 'testnet', identity: ID, privateKeyHex: OWN.privateKeyHex, endpoints: endpoints as never});
    assert.equal(((client as any).ledgerInvoices as LedgerInvoices).invoiceQuorum(), expected);
  });
}

test('S1: the explicit opt-in allows one node and a higher setting still applies', () => {
  const endpoints = {ledgerNodes: ['http://localhost:5260'], contracts: {invoices: OTHER_CONTRACT}};
  const q = (o: Partial<VarnirClientOptions>) => ((new VarnirClient({network: 'testnet', identity: ID, privateKeyHex: OWN.privateKeyHex, endpoints, ...o}) as any).ledgerInvoices as LedgerInvoices).invoiceQuorum();
  assert.equal(q({allowSingleNodeInvoiceReads: true}), 1);
  assert.equal(q({allowSingleNodeInvoiceReads: true, nodeReadQuorum: 3}), 3);
  assert.equal(q({nodeReadQuorum: 3}), 3);
});

for (const call of ['create', 'cancel']) {
  test(`S1: too few nodes is VALIDATION up front naming the number needed (${call})`, async () => {
    const client = new VarnirClient({network: 'testnet', identity: ID, privateKeyHex: OWN.privateKeyHex, endpoints: {ledgerNodes: ['http://localhost:5260'], contracts: {invoices: OTHER_CONTRACT}}});
    (client as any).invoiceNodeRead = async () => assert.fail('no read may be made');
    const error = await rejects(call === 'create' ? client.createInvoice({chain: 'niles', name: 'x', amount: '1'}) : client.cancelInvoice('a'.repeat(64)));
    assert.equal(error.code, 'VALIDATION');
    assert.equal(error.retryable, false);
    assert.match(error.message, /at least 2 ledger nodes/);
    assert.match(error.message, /Got 1/);
  });
}

test('S1: no ledger nodes at all is refused first', async () => {
  const client = new VarnirClient({network: 'testnet', identity: ID, privateKeyHex: OWN.privateKeyHex, endpoints: {ledgerNodes: []}});
  assert.equal((await rejects(client.createInvoice({chain: 'niles', name: 'x', amount: '1'}))).code, 'VALIDATION');
});

it(
  'S1: two configured nodes outside the testnet contract are enough, and every read asks 2',
  async (e) => {
    reuse(e, W1);
    await e.create();
    assert.ok(e.readQuorums.length > 0 && e.readQuorums.every((q) => q === 2));
  },
  {endpoints: {ledgerNodes: NODES, contracts: {invoices: OTHER_CONTRACT}}},
);

test('the real invoice read never falls back to a gateway, even with nodeReadGatewayFallback', async () => {
  const client = new VarnirClient({network: 'testnet', identity: ID, privateKeyHex: OWN.privateKeyHex, nodeReadGatewayFallback: true});
  const urls: string[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (url: string) => {
    urls.push(String(url));
    return {ok: false, status: 503, text: async () => 'down', json: async () => ({})};
  }) as unknown as typeof fetch;
  try {
    const out = await (client as any).invoiceNodeRead(['a'.repeat(64)], 2);
    assert.equal(out.get('a'.repeat(64)).doc, null);
    assert.ok(!out.get('a'.repeat(64)).why.startsWith('not found on'), 'a failed read is never an agreed absence');
    assert.ok(urls.length > 0 && urls.every((u) => u.includes('node')), urls.join(', '));
    assert.ok(!urls.some((u) => u.includes('/console/stream/')), 'no gateway read');
  } finally {
    globalThis.fetch = original;
  }
});

// ── nextFreeAmount is only ever set where the SDK computed it ──────────────

test('errors built from node text never carry a next free amount', () => {
  const text = 'Invoices - INVOICE_AMOUNT_TAKEN 1000001: an open invoice';
  for (const code of ['CONTRACT_REJECTED', 'OUTCOME_UNKNOWN', 'NOT_OWNER', 'TENANT_NEEDS_GATEWAY'] as const) assert.equal(new VarnirError(code, text).nextFreeAmount, undefined);
  assert.equal(new LedgerRejection(text).nextFreeAmount, undefined);
});

it('the unknown-outcome and tenancy wrappers carry none', async (e) => {
  reuse(e, W1);
  e.refusals = ['Invoices - INVOICE_AMOUNT_TAKEN 1000001: x'];
  e.refusalsAfterTransportFailure = true;
  const error = await rejects(e.create({onAmountTaken: 'nextFree'}));
  assert.equal(error.code, 'OUTCOME_UNKNOWN');
  assert.match(error.message, /1000001/);
  assert.equal(error.nextFreeAmount, undefined);
  e.refusals = ['Invoices - this identity belongs to a tenancy ... INVOICE_AMOUNT_TAKEN 7'];
  e.refusalsAfterTransportFailure = false;
  const e2 = await rejects(e.create({amount: '2'}));
  assert.equal(e2.code, 'CONTRACT_REJECTED');
  assert.equal(e2.nextFreeAmount, undefined);
});

// ── a tenancy member: member-signed invoices ───────────────────────────────

const TENANT = '7e'.repeat(32);
const ASSET = `TRX-NILE:${USDT}`;
const RULE = {service: {bps: 100, assets: {[ASSET]: {min: '250000', flat: '0'}}}, deposit: {bps: 50, assets: {[ASSET]: {min: '100000', flat: '0'}}}};
const CEILING = {service: {bps: 120, assets: {[ASSET]: {min: '500000', flat: '100000'}}}, deposit: {bps: 100, assets: {[ASSET]: {min: '500000', flat: '0'}}}, version: 1};
const tenantMaster = (o: Record<string, any> = {}, rule: Record<string, unknown> = {memberSigned: true}) => ({
  kind: 'varnir.tenant',
  tenantId: TENANT,
  signing: {mode: 'membership', leaseMs: 30 * DAY},
  suspended: false,
  feeConfig: {version: 3, shards: 4, rates: {}, invoiceFee: {...RULE, ...rule}},
  invoiceFeeCeiling: CEILING,
  creditPrices: {'invoice.service': 5, 'invoice.deposit': 5},
  ...o,
});
const member = (e: Env, master = tenantMaster(), tm: Record<string, unknown> = {}) => {
  e.streams[TENANT] = master;
  e.streams[ID] = {tm: {h: tenantMemberHash(master, ID), issued: 10, expires: Date.now() + 10 * DAY, m: TENANT, ...tm}};
  registry(e, usdt());
  reuse(e, W1);
};

it('a member of a tenancy that allows member-signed invoices signs a tenancy invoice itself, tag-free: no tenancy hint, the terms in invoice.fees', async (e) => {
  member(e);
  const inv = await e.create({amount: '100', currency: 'USDT'});
  const tx = e.txOf();
  assert.deepEqual(Object.keys(tx), ['$namespace', '$contract', '$entry', '$i', '$o', '$expire'], 'no $r.tenant');
  const fees = invoiceTermsFor(tenantMaster(), 3, 'TRX-NILE', USDT);
  const shard = shardStreamId(TENANT, shardIndexFor(ID, tenantMaster().feeConfig));
  assert.deepEqual(tx.$i, {owner: {$stream: ID, invoice: {network: 'TRX-NILE', token: USDT, amount: '100000000', expires: tx.$i.owner.invoice.expires, fees}}}, 'no tenant tag, no $i.tenant: nothing for the tenancy to sign');
  assert.deepEqual(tx.$o, {wallet: {$stream: W1}, tenant: {$stream: shard}});
  assert.ok(tx.$expire <= Date.now() + 60 * 60_000, 'a member-signed create carries $expire within the hour');
  assert.deepEqual(Object.keys(e.sent[0].$sigs), [ID], 'the member alone signs');
  assert.ok(verifyPayload(tx, e.sent[0].$sigs[ID], OWN.publicKeyHex));
  assert.deepEqual(inv.tenant, {id: TENANT, shardId: shard, fees});
  assert.equal(inv.rawAmount, '100000000');
  assert.equal(e.sent.length, 1);
});

it('an older Varnir.Invoices (refuses invoice.fees as a field) gets the tagged member-signed shape in the same call, once', async (e) => {
  member(e);
  e.refusals = ['Invoices - invoice.fees is not a field (network, token, amount, expires)'];
  const inv = await e.create({amount: '100', currency: 'USDT'});
  assert.equal(e.sent.length, 2);
  const fees = invoiceTermsFor(tenantMaster(), 3, 'TRX-NILE', USDT);
  const shard = shardStreamId(TENANT, shardIndexFor(ID, tenantMaster().feeConfig));
  assert.deepEqual(e.txOf(0).$i.owner.invoice.fees, fees, 'tag-free first');
  const tx = e.txOf(1);
  assert.equal(tx.$i.owner.invoice.fees, undefined);
  assert.deepEqual(tx.$i.owner.tenant, {id: TENANT, version: 3, maxFee: '0', invoiceFee: fees});
  assert.deepEqual(tx.$o, {wallet: {$stream: W1}, tenant: {$stream: shard}});
  assert.deepEqual(tx.$r, {tenant: TENANT});
  assert.equal(tx.$i.tenant, undefined, 'never the retired tenancy-signed shape');
  assert.equal(inv.id, invoiceIdOf(e.umid(1)));
});

it('a clash after the fallback is still followed (the fallback is not one of the clash attempts) and stays tagged', async (e) => {
  member(e);
  e.streams[W1] = walletDoc(W1, {openInvoices: {[invoiceIndexKey('TRX-NILE', USDT, '100000000')]: {invoiceId: 'other', expires: Date.now() + DAY}}});
  e.refusals = ['Invoices - invoice.fees is not a field (network, token, amount, expires)'];
  const c = await e.create({amount: '100', currency: 'USDT', onAmountTaken: 'nextFree'});
  assert.equal(c.rawAmount, '100000001');
  assert.ok(e.sent.slice(1).every((x: any) => x.$tx.$i.owner.tenant?.id === TENANT));
});

const OLDER = 'Invoices - invoice.fees is not a field (network, token, amount, expires)';

for (const fixed of [false, true]) {
  it(`REGRESSION: a tag-free create that committed although a node refused it (mixed versions) is found, never created again${fixed ? ' (with fixedExpireAt)' : ''}`, async (e) => {
    member(e);
    e.commitThen = OLDER; // committed, and the answer is the older contract's clean refusal
    const inv = await e.create({amount: '100', currency: 'USDT', ...(fixed ? {fixedExpireAt: Date.now() + 120_000} : {})});
    assert.equal(e.sent.length, 1, 'nothing re-signed in the tagged shape');
    assert.equal(e.committed.length, 1);
    assert.equal(inv.id, invoiceIdOf(e.umid(1)));
  });

  it(`REGRESSION: after the fallback, a clash that is the tag-free create committing late is our invoice, not a reason to take the next amount${fixed ? ' (with fixedExpireAt)' : ''}`, async (e) => {
    member(e);
    e.refusals = [OLDER];
    // The tag-free create lands late: after the fallback's own look, before the tagged create reaches the ledger.
    const c = e.client as any;
    const read = c.invoiceNodeRead;
    let landed = false;
    c.invoiceNodeRead = async (ids: string[], quorum: number) => {
      const out = await read(ids, quorum);
      if (!landed && e.sent.length === 1 && ids.includes(W1)) {
        landed = true;
        const tx = e.txOf(0);
        const umid = createHash('sha256').update(JSON.stringify(tx)).digest('hex');
        e.committed.push(umid);
        e.commit(tx, umid);
      }
      return out;
    };
    const inv = await e.create({amount: '100', currency: 'USDT', onAmountTaken: 'nextFree', ...(fixed ? {fixedExpireAt: Date.now() + 120_000} : {})});
    assert.ok(landed);
    assert.equal(e.sent.length, 2, 'the tag-free create, then the tagged one the ledger refused as taken');
    assert.equal(e.committed.length, 1, 'no second invoice');
    assert.equal(inv.id, invoiceIdOf(e.umid(1)));
    assert.equal(inv.rawAmount, '100000000', 'not moved to the next free amount');
  });
}

it('REGRESSION: after one clean refusal of the tag-free shape, the same client signs the tagged shape directly', async (e) => {
  member(e);
  e.refusals = [OLDER];
  await e.create({amount: '100', currency: 'USDT'});
  assert.equal(e.sent.length, 2);
  await e.create({amount: '101', currency: 'USDT'});
  assert.equal(e.sent.length, 3, 'no tag-free attempt the second time');
  assert.equal(e.txOf().$i.owner.tenant?.id, TENANT);
  assert.equal(e.txOf().$i.owner.invoice.fees, undefined);
});

it('only that refusal falls back: after a transport failure, or for a hub invoice, nothing is re-signed in the other shape', async (e) => {
  member(e);
  e.refusals = ['Invoices - invoice.fees is not a field (network, token, amount, expires)'];
  e.refusalsAfterTransportFailure = true;
  const error = await rejects(e.create({amount: '100', currency: 'USDT'}));
  assert.equal(error.code, 'OUTCOME_UNKNOWN');
  assert.equal(e.sent.length, 1);
  assert.equal(e.txOf().$i.owner.tenant, undefined);
});

it('a member-signed retry with the token is looked up like a hub one', async (e) => {
  member(e);
  const fixed = Date.now() + 120_000;
  e.loseReply = 1;
  await rejects(e.create({amount: '100', currency: 'USDT', fixedExpireAt: fixed}));
  const inv = await e.create({amount: '100', currency: 'USDT', fixedExpireAt: fixed});
  assert.equal(e.sent.length, 1);
  assert.equal(inv.id, invoiceIdOf(e.umid(1)));
  assert.equal(e.sent[0].$tx.$expire, fixed);
});

for (const [label, master] of [
  ['the rule has no memberSigned', tenantMaster({}, {})],
  ['live signing', tenantMaster({signing: {mode: 'live'}})],
  ['no signing (live)', tenantMaster({signing: undefined})],
] as const) {
  it(`a member whose tenancy does not allow member-signed invoices is VALIDATION before signing, never sent to a gateway (${label})`, async (e) => {
    member(e, master as never);
    const error = await rejects(e.create({amount: '100', currency: 'USDT'}));
    assert.equal(error.code, 'VALIDATION');
    assert.match(error.message, /does not allow member-signed invoices/);
    assert.doesNotMatch(error.message, /gateway/);
    assert.equal(e.sent.length, 0);
  });
}

it('a member whose membership was revoked is TENANT_NOT_MEMBER before signing', async (e) => {
  member(e, tenantMaster({revokedBefore: 50}));
  assert.equal((await rejects(e.create({amount: '100', currency: 'USDT'}))).code, 'TENANT_NOT_MEMBER');
  assert.equal(e.sent.length, 0);
});

it('no membership lease: a record past expires is still a member and signs a tenancy invoice', async (e) => {
  member(e, tenantMaster(), {expires: Date.now() - 10 * DAY});
  const inv = await e.create({amount: '100', currency: 'USDT'});
  assert.equal(e.txOf().$o.tenant?.$stream, inv.tenant?.shardId);
  assert.equal(inv.tenant?.id, TENANT);
});

it('no membership lease: a lease ending before $expire is no refusal', async (e) => {
  member(e, tenantMaster(), {expires: Date.now() + 60_000});
  const inv = await e.create({amount: '100', currency: 'USDT'});
  assert.equal(inv.tenant?.id, TENANT);
});

it('no membership lease: a revoked record is still refused (TENANT_NOT_MEMBER), past expires or not', async (e) => {
  member(e, tenantMaster({revokedBefore: 10}), {expires: Date.now() - 10 * DAY});
  assert.equal((await rejects(e.create({amount: '100', currency: 'USDT'}))).code, 'TENANT_NOT_MEMBER');
  assert.equal(e.sent.length, 0);
});

it("tenancyInvoice 'refuse': a member's tenancy invoice is VALIDATION and nothing is signed", async (e) => {
  member(e);
  const error = await rejects(e.create({amount: '100', currency: 'USDT', tenancyInvoice: 'refuse'}));
  assert.equal(error.code, 'VALIDATION');
  assert.match(error.message, /tenancyInvoice: 'refuse'/);
  assert.equal(e.sent.length, 0);
  assert.equal(e.claimed.length, 0, 'no wallet claimed either');
});

it("tenancyInvoice 'refuse' still creates a hub invoice for an identity in no tenancy", async (e) => {
  reuse(e, W1);
  const inv = await e.create({tenancyInvoice: 'refuse'});
  assert.equal(inv.tenant, undefined);
  assert.equal(e.sent.length, 1);
});

it('a bad tenancyInvoice value is VALIDATION', async (e) => {
  reuse(e, W1);
  assert.equal((await rejects(e.create({tenancyInvoice: 'maybe'}))).code, 'VALIDATION');
  assert.equal(e.sent.length, 0);
});

it('an asset the tenancy does not invoice is VALIDATION before signing', async (e) => {
  member(e);
  const error = await rejects(e.create({amount: '1'}));
  assert.equal(error.code, 'VALIDATION');
  assert.match(error.message, /does not invoice TRX-NILE:#native/);
  assert.equal(e.sent.length, 0);
});

it('a sub-tenancy member is refused (no invoice fees yet)', async (e) => {
  member(e, tenantMaster({parentId: 'pp'.repeat(32)}));
  assert.equal((await rejects(e.create({amount: '100', currency: 'USDT'}))).code, 'VALIDATION');
  assert.equal(e.sent.length, 0);
});

it('an older membership record that names no tenancy is VALIDATION, signing nothing', async (e) => {
  member(e, tenantMaster(), {m: undefined});
  assert.equal((await rejects(e.create({amount: '100', currency: 'USDT'}))).code, 'VALIDATION');
  assert.equal(e.sent.length, 0);
});

it('an unreadable identity or tenancy signs nothing (retryable)', async (e) => {
  member(e);
  e.unreadable.add(ID);
  assert.equal((await rejects(e.create({amount: '100', currency: 'USDT'}))).code, 'NODE_UNREACHABLE');
  e.unreadable.delete(ID);
  e.unreadable.add(TENANT);
  assert.equal((await rejects(e.create({amount: '100', currency: 'USDT'}))).code, 'NODE_UNREACHABLE');
  assert.equal(e.sent.length, 0);
});

it('a member\'s wallet carrying its own tenancy\'s deposit fee takes the invoice; another tenancy\'s does not', async (e) => {
  member(e);
  e.wallets = [wallet(W1), wallet(W2)];
  e.streams[W1] = walletDoc(W1, {depositFeeRule: {tenantId: 'other'}});
  e.streams[W2] = walletDoc(W2, {depositFeeRule: {tenantId: TENANT}});
  const inv = await e.create({amount: '100', currency: 'USDT'});
  assert.equal(inv.walletId, W2);
  assert.deepEqual(walletsSent(e), [W2]);
});

it('the ledger refusing a member-signed create (flag turned off meanwhile) is CONTRACT_REJECTED, never a gateway hint', async (e) => {
  for (const refusal of [
    "Invoices - this tenancy approves each invoice: name your shard in $i.tenant, signed by the tenancy's key (its gateway), or ask the tenancy to allow member-signed invoices",
    'Invoices - this tenancy does not allow member-signed invoices (its invoice fee rule has no memberSigned: true), and every tenancy invoice is member-signed: ask the tenancy to allow them',
  ]) {
    member(e);
    e.sent.length = 0;
    e.refusals = [refusal];
    const error = await rejects(e.create({amount: '100', currency: 'USDT'}));
    assert.equal(error.code, 'CONTRACT_REJECTED');
    assert.match(error.message, /^This identity belongs to a tenancy that does not allow member-signed invoices/);
    assert.equal(e.sent.length, 1, 'not re-signed in the older shape');
  }
});

it('a member-signed retry finds its first invoice even after the tenancy turned memberSigned off', async (e) => {
  member(e);
  const fixed = Date.now() + 120_000;
  e.loseReply = 1;
  await rejects(e.create({amount: '100', currency: 'USDT', fixedExpireAt: fixed}));
  e.streams[TENANT] = tenantMaster({}, {});
  const inv = await e.create({amount: '100', currency: 'USDT', fixedExpireAt: fixed});
  assert.equal(inv.id, invoiceIdOf(e.umid(1)));
  assert.equal(e.sent.length, 1);
});

it('a tenancy not in membership signing gets its own wording (VALIDATION)', async (e) => {
  member(e, tenantMaster({signing: {mode: 'live'}}));
  const error = await rejects(e.create({amount: '100', currency: 'USDT'}));
  assert.equal(error.code, 'VALIDATION');
  assert.match(error.message, /signs every transaction itself/);
});

it('without a token a member refusal comes before any wallet is claimed', async (e) => {
  member(e, tenantMaster({}, {}));
  e.wallets = [];
  assert.equal((await rejects(e.create({amount: '100', currency: 'USDT', newWallet: true}))).code, 'VALIDATION');
  assert.deepEqual(e.claimed, []);
});

it('after signed creates were refused the error never says nothing was signed', async (e) => {
  reuse(e, W1, W2);
  e.refusals = ['Invoices - INVOICE_WALLET_FULL: x'];
  e.beforeSubmit = () => e.unreadable.add(W2);
  const error = await rejects(e.create());
  assert.equal(error.code, 'NODE_UNREACHABLE');
  assert.match(error.message, /Every create this call signed was refused, so nothing was committed/);
  assert.ok(!error.message.includes('Nothing was signed'));
});

it('a claimed wallet whose claim answer names another address says so', async (e) => {
  e.claim = (chain, keyMethod) => {
    e.claimed.push(chain);
    e.streams[W3] = walletDoc(W3, {address: 'LEDGER-NEW'});
    return {...wallet(W3, chain, keyMethod as 'standard'), address: 'GATEWAY-LIE'};
  };
  const error = await rejects(e.create());
  assert.match(error.message, /claim answer named the address GATEWAY-LIE, but the ledger holds LEDGER-NEW/);
});

for (const [label, at] of [['in the past', -1000], ['too far ahead', 31 * 60_000], ['not a number', NaN]] as const) {
  it(`cancelInvoice refuses a fixedExpireAt ${label}`, async (e) => {
    e.streams[INV] = invoiceDoc();
    assert.equal((await rejects(e.client.cancelInvoice(INV, {fixedExpireAt: Date.now() + at}))).code, 'VALIDATION');
    assert.equal(e.sent.length, 0);
  });
}

it('a Transaction Exists whose invoice names another creator is OUTCOME_UNKNOWN, never returned', async (e) => {
  const fixed = retryEnv(e);
  await e.create({fixedExpireAt: fixed});
  const id = invoiceIdOf(e.umid(1));
  e.streams[id] = {...e.streams[id], creator: 'e'.repeat(64)};
  e.streams[W1].openInvoices = {};
  assert.equal((await rejects(e.create({fixedExpireAt: fixed}))).code, 'OUTCOME_UNKNOWN');
});

it('a Transaction Exists after a transport failure also finds the invoice by its umid', async (e) => {
  const fixed = retryEnv(e);
  await e.create({fixedExpireAt: fixed});
  e.streams[W1].openInvoices = {};
  e.refusals = [`Transaction Exists : ${e.umid(1)}`];
  e.refusalsAfterTransportFailure = true;
  const inv = await e.create({fixedExpireAt: fixed});
  assert.equal(inv.id, invoiceIdOf(e.umid(1)));
});

it('a Transaction Exists invoice with a malformed amount is OUTCOME_UNKNOWN', async (e) => {
  const fixed = retryEnv(e);
  await e.create({fixedExpireAt: fixed});
  const id = invoiceIdOf(e.umid(1));
  e.streams[id] = {...e.streams[id], amount: '1e6'};
  e.streams[W1].openInvoices = {};
  assert.equal((await rejects(e.create({fixedExpireAt: fixed}))).code, 'OUTCOME_UNKNOWN');
});
