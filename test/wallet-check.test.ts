/**
 * Wallet check (the check-wallet design §11)
 * from the SDK side: `checkWallet` and its companions against a fake check
 * backend (the /api/check routes as the scanner's app/api/check/** answer
 * them), a fake ledger (Varnir.Plans holdService, as runHoldService validates
 * it) and a fake TronGrid. No network: every fetch is answered by `world`.
 *
 * What is pinned: the wire contract (paths, signing tags, bodies), the hold
 * transaction's exact shape, the maxPrice guard refusing before anything is
 * paid, the typed errors, the ref as the idempotency key (a retry after a
 * timeout charges once), abort, the proxy fallback, and strict parsing of
 * every answer.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import {VarnirClient} from '../src/varnir-client';
import {verifyPayload} from '../src/pq-keys';
import {VarnirError} from '../src/errors';
import {tronHexToBase58} from '../src/wallet-check-fetch';
import {
  ChargePendingError,
  HoldRejectedError,
  InsufficientCreditsError,
  PriceTooHighError,
  QuoteExpiredError,
  RateLimitedError,
  UploadRejectedError,
  WalletCheckError,
  WalletCheckNotEnabledError,
  WalletCheckUnavailableError,
  WALLET_CHECK_DISCLAIMER,
} from '../src/wallet-check';

type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any

const API = 'http://api.invalid';
const NODE = 'http://node.invalid';
const PLANS = '7'.repeat(64);
const PLANS_CONFIG = '8'.repeat(64);
const DAY = 86_400_000;
const ADDRESS = tronHexToBase58('41' + 'ab'.repeat(20));
const CP = tronHexToBase58('41' + 'cd'.repeat(20));
const CP2 = tronHexToBase58('41' + 'ef'.repeat(20));
const USDT = 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t';
const FAST = {startRps: 1000, maxRps: 1000, rpsMarginMs: 0, backoffMs: 1};

const PRICES: Record<string, number> = {
  'check.basic': 100,
  'check.deep.s': 300,
  'check.deep.m': 500,
  'check.deep.l': 800,
  'check.addon.signers': 100,
  'check.addon.opus': 200,
};

(VarnirClient as unknown as {walletCheckRetryDelayMs: number}).walletCheckRetryDelayMs = 1;

const own = VarnirClient.generateKey('secp256k1');
const identity = VarnirClient.computeIdentity(own.publicKeyHex);

function client(): VarnirClient {
  return new VarnirClient({
    network: 'testnet',
    identity,
    privateKeyHex: own.privateKeyHex,
    endpoints: {
      gateways: ['http://g.invalid'],
      ledgerNodes: [NODE],
      apiBaseUrl: API,
      contracts: {plans: PLANS, plansConfig: PLANS_CONFIG},
    },
  });
}

function hex(n: number, width = 64): string {
  return n.toString(16).padStart(width, '0');
}

function b64url22(seed: number): string {
  return ('A' + seed.toString(36)).padEnd(22, 'x').slice(0, 22);
}

// ─── the fake world ──────────────────────────────────────────────────────

interface Run {
  id: string;
  ref: string;
  body: Json;
  status: 200 | 202;
}

interface WorldOptions {
  balance?: number;
  transfers?: number;
  multiKey?: boolean;
  freeEligible?: boolean;
  /** TronGrid answers 429 to every read whose URL includes this. */
  trongrid429?: string;
  /** Overrides for the quote answer (malformed-answer tests). */
  quoteBody?: (body: Json) => Json;
  /** Overrides for the run answer (malformed-answer tests). */
  runBody?: (body: Json) => Json;
  /** A refusal for POST /api/check: [status, body]. */
  runRefusal?: [number, Json];
  /** The first POST /api/check answers 202 (charge pending). */
  chargePendingOnce?: boolean;
  /** The first POST /api/check does the run but its answer is lost (network error). */
  loseFirstRunAnswer?: boolean;
  /** The ledger refuses holdService with this message. */
  holdRefusal?: string;
  onTronGrid?: (url: string) => void;
}

function world(opts: WorldOptions = {}) {
  const calls: Array<{method: string; url: string; body?: string; headers: Record<string, string>}> = [];
  const holdsTx: Json[] = [];
  const ledger = {balance: opts.balance ?? 1000, holds: [] as Json[], settled: [] as string[]};
  const runs = new Map<string, Run>();
  const issued = new Set<string>();
  const shared = new Map<string, boolean>();
  let quoteCount = 0;
  let runPosts = 0;
  let captures = 0;
  const trongrid: string[] = [];
  const proxied: string[] = [];
  const now = Date.now();
  const transferCount = opts.transfers ?? 3;

  const json = (status: number, body: unknown, headers: Record<string, string> = {}) => {
    const text = JSON.stringify(body);
    return {
      ok: status >= 200 && status < 300,
      status,
      headers: {get: (k: string) => headers[k.toLowerCase()] ?? null},
      text: async () => text,
      json: async () => JSON.parse(text),
    };
  };

  /** Verifies X-Varnir-* over `${tag}\n${ts}\n${body}` and that the key is the identity's own. */
  const signedBy = (tag: string, headers: Record<string, string>, body: string): boolean => {
    const pub = headers['X-Varnir-Api-Key'];
    const ts = headers['X-Varnir-Timestamp'];
    const sig = headers['X-Varnir-Signature'];
    if (!pub || !ts || !sig) return false;
    return verifyPayload(`${tag}\n${ts}\n${body}`, sig, pub) && VarnirClient.computeIdentity(pub) === identity;
  };

  const priceKeys = (depth: string, size: string, multisig: boolean, premium: boolean) => {
    if (depth === 'basic') return ['check.basic'];
    const keys = [`check.deep.${size[0]}`];
    if (multisig) keys.push('check.addon.signers');
    if (premium) keys.push('check.addon.opus');
    return keys;
  };

  const report = (depth: string, score: number) => ({
    v: 1,
    chain: 'tron',
    address: ADDRESS,
    depth,
    generatedAt: now,
    engineVersion: 1,
    score: {value: score, band: {id: 'normal', min: 60, label: 'Normal'}, signals: [], top3: [], confidence: 'medium', notEnoughHistory: false, scoringVersion: 1},
    adjustment: null,
    writer: {
      walletType: {kind: 'personal', confidence: 'medium', why: 'Ordinary activity.'},
      headline: 'A personal wallet with steady activity.',
      facts: [],
      patterns: [],
      changes: [],
      caveats: [],
    },
    verification: {spotChecks: 2, passed: 2, verified: true},
    disclaimer: WALLET_CHECK_DISCLAIMER,
  });

  const resultOf = (id: string, depth: string, price: number, free: boolean, status: 'charged' | 'free' | 'charge_pending') => ({
    id,
    report: report(depth, 72),
    score: 72,
    band: 'normal',
    cached: false,
    older: false,
    checkedAt: now,
    depth,
    requestedDepth: depth,
    price: free ? 0 : price,
    charged: status === 'charged',
    free,
    chargePending: status === 'charge_pending',
    verified: true,
    share: null,
    disclaimer: WALLET_CHECK_DISCLAIMER,
  });

  const parseRef = (ref: string) => {
    const m = /^c1\.([bd])([sml])([01])([01])\.([0-9a-z]+)\./.exec(ref);
    if (!m) return null;
    return {
      depth: m[1] === 'b' ? 'basic' : 'deep',
      size: ({s: 'small', m: 'medium', l: 'large'} as Record<string, string>)[m[2]!]!,
      multisig: m[3] === '1',
      premium: m[4] === '1',
      notAfter: parseInt(m[5]!, 36),
    };
  };

  const trongridAnswer = (url: string) => {
    const u = new URL(url);
    const path = u.pathname;
    if (path === `/v1/accounts/${ADDRESS}`) {
      const owner = opts.multiKey
        ? {threshold: 2, keys: [{address: ADDRESS, weight: 1}, {address: CP2, weight: 1}]}
        : {threshold: 1, keys: [{address: ADDRESS, weight: 1}]};
      return {data: [{create_time: now - 400 * DAY, balance: 5_000_000, owner_permission: owner, trc20: [{[USDT]: '1000000'}]}]};
    }
    if (path === `/v1/accounts/${ADDRESS}/transactions/trc20`) {
      if (u.searchParams.has('max_timestamp')) return {data: []};
      const page = Number(u.searchParams.get('fingerprint') ?? '0');
      const rows = [];
      for (let i = page * 200; i < Math.min(transferCount, (page + 1) * 200); i++) {
        rows.push({
          type: 'Transfer',
          transaction_id: hex(i + 1),
          block_timestamp: now - DAY - i * 60_000,
          token_info: {address: USDT},
          from: i % 2 ? ADDRESS : CP,
          to: i % 2 ? CP : ADDRESS,
          value: '1000000',
        });
      }
      const more = (page + 1) * 200 < transferCount;
      const next = new URL(url);
      next.searchParams.set('fingerprint', String(page + 1));
      return {data: rows, meta: more ? {links: {next: next.toString()}} : {}};
    }
    if (path === `/v1/accounts/${ADDRESS}/transactions`) return {data: []};
    if (path.startsWith('/v1/accounts/')) return {data: [{create_time: now - 100 * DAY}]};
    return null;
  };

  const original = globalThis.fetch;
  globalThis.fetch = (async (input: string, init?: {method?: string; body?: string; headers?: Record<string, string>; signal?: AbortSignal}) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    const headers = init?.headers ?? {};
    calls.push({method, url, body: init?.body, headers});
    if (init?.signal?.aborted) {
      const e = new Error('aborted');
      e.name = 'AbortError';
      throw e;
    }

    // TronGrid, direct.
    if (url.startsWith('https://api.trongrid.io/')) {
      trongrid.push(url);
      opts.onTronGrid?.(url);
      if (opts.trongrid429 && url.includes(opts.trongrid429)) return json(429, {});
      const body = trongridAnswer(url);
      return body ? json(200, body) : json(404, {});
    }

    // The ledger.
    if (url.startsWith(NODE)) {
      const tx = JSON.parse(String(init?.body));
      holdsTx.push(tx);
      if (opts.holdRefusal) return json(200, {$summary: {commit: 0, errors: [opts.holdRefusal]}});
      const o = tx.$tx.$i.owner;
      const same = ledger.holds.find((h) => h.ref === o.ref);
      if (same) return json(200, {$umid: hex(holdsTx.length), $summary: {commit: 1}});
      if (ledger.settled.includes(o.ref)) return json(200, {$summary: {commit: 0, errors: [`Plans - ref ${o.ref} was already settled`]}});
      if (ledger.balance < o.credits) {
        return json(200, {$summary: {commit: 0, errors: [`Credits - not enough credits: this needs ${o.credits} and ${ledger.balance} are available`]}});
      }
      ledger.balance -= o.credits;
      ledger.holds.push({ref: o.ref, credits: o.credits, priceKeys: o.priceKeys});
      return json(200, {$umid: hex(holdsTx.length), $summary: {commit: 1}});
    }

    if (!url.startsWith(API)) return json(404, {});
    const u = new URL(url);
    const path = u.pathname;
    // The backend signs each request over its own method, path and query (check-api/http.ts requestTag).
    const tag = `${method} ${u.pathname}${u.search}`;

    // The proxy.
    if (path.startsWith('/api/check/chain/')) {
      proxied.push(url);
      if (!signedBy(tag, headers, '') || u.searchParams.get('identity') !== identity) {
        return json(401, {error: 'unauthorised', message: 'Invalid signature.'});
      }
      const upstream = new URL('https://api.trongrid.io' + path.slice('/api/check/chain'.length));
      for (const [k, v] of u.searchParams) if (k !== 'identity' && k !== 'chain') upstream.searchParams.set(k, v);
      const body = trongridAnswer(upstream.toString());
      if (body?.meta?.links?.next) {
        const n = new URL(body.meta.links.next);
        body.meta.links.next = `${API}/api/check/chain${n.pathname}${n.search}`;
      }
      return body ? json(200, body) : json(404, {});
    }

    if (path === '/api/check/quote') {
      quoteCount++;
      if (!signedBy(tag, headers, '') || u.searchParams.get('identity') !== identity) {
        return json(401, {error: 'unauthorised', message: 'Invalid signature.'});
      }
      const depth = u.searchParams.get('depth')!;
      const size = u.searchParams.get('size') ?? 'small';
      const multisig = u.searchParams.get('multisig') === '1';
      const premium = u.searchParams.get('premium') === '1';
      const keys = priceKeys(depth, size, multisig, premium);
      const breakdown = keys.map((key) => ({key, credits: PRICES[key]!}));
      const price = breakdown.reduce((s, b) => s + b.credits, 0);
      const notAfter = Date.now() + 870_000;
      const code = `${depth[0]}${size[0]}${multisig ? 1 : 0}${premium ? 1 : 0}`;
      const ref = `c1.${code}.${notAfter.toString(36)}.${b64url22(quoteCount)}.${b64url22(quoteCount + 1000)}`;
      issued.add(ref);
      const body = {
        depth,
        size,
        multisig,
        premium,
        service: 'check',
        priceKeys: keys,
        breakdown,
        price,
        cap: 1000,
        ref,
        notAfter,
        holdMs: 900_000,
        config: {enabled: true, tiers: ['free', 'trader']},
        freeEligible: opts.freeEligible ?? false,
        freeReason: opts.freeEligible ? null : 'used',
        freeNextAt: null,
        disclaimer: WALLET_CHECK_DISCLAIMER,
      };
      return json(200, opts.quoteBody ? opts.quoteBody(body) : body);
    }

    if (path === '/api/check' && method === 'POST') {
      runPosts++;
      const text = String(init?.body);
      const body = JSON.parse(text);
      if (!signedBy(tag, headers, text) || body.owner !== identity) {
        return json(401, {error: 'unauthorised', message: 'Invalid signature.'});
      }
      assert.deepEqual(Object.keys(body).sort(), ['depth', 'owner', 'ref', 'upload', ...(body.refresh !== undefined ? ['refresh'] : [])].sort());
      if (opts.runRefusal) return json(opts.runRefusal[0], opts.runRefusal[1]);
      if (!issued.has(body.ref)) return json(400, {error: 'bad_ref', message: "The ref isn't one this server issued."});
      const prior = runs.get(body.ref);
      if (prior) {
        if (prior.status === 202) {
          prior.status = 200;
          prior.body = {...prior.body, charged: true, chargePending: false};
        }
        return json(prior.status, prior.body);
      }
      const r = parseRef(body.ref)!;
      const keys = priceKeys(r.depth, r.size, r.multisig, r.premium);
      const price = keys.reduce((s, k) => s + PRICES[k]!, 0);
      const free = opts.freeEligible === true;
      if (!free) {
        const hold = ledger.holds.find((h) => h.ref === body.ref);
        if (!hold) return json(409, {error: 'hold_missing', message: 'No credit hold for this check was found on the ledger yet.'});
        if (hold.credits !== price) return json(409, {error: 'hold_mismatch', message: 'The hold does not match.'});
        ledger.holds = ledger.holds.filter((h) => h !== hold);
        ledger.settled.push(body.ref);
        captures++;
      }
      assert.equal(body.upload.address, ADDRESS);
      const pending = opts.chargePendingOnce && runs.size === 0;
      const id = hex(runs.size + 1, 32);
      const answer = resultOf(id, r.depth, price, free, free ? 'free' : pending ? 'charge_pending' : 'charged');
      const run: Run = {id, ref: body.ref, body: opts.runBody ? opts.runBody(answer) : answer, status: pending ? 202 : 200};
      runs.set(body.ref, run);
      if (opts.loseFirstRunAnswer && runs.size === 1) throw new TypeError('fetch failed: socket hang up');
      return json(run.status, run.body);
    }

    if (path === '/api/check/reports') {
      if (!signedBy(tag, headers, '') || u.searchParams.get('identity') !== identity) {
        return json(401, {error: 'unauthorised', message: 'Invalid signature.'});
      }
      const item = (i: number) => ({
        id: hex(i, 32),
        chain: 'tron',
        address: ADDRESS,
        depth: 'basic',
        requestedDepth: 'basic',
        score: 70 + i,
        band: 'normal',
        credits: 100,
        free: false,
        cached: false,
        shared: false,
        status: 'charged',
        checkedAt: now - i,
        createdAt: now - i,
      });
      const cursor = u.searchParams.get('cursor');
      if (!cursor) return json(200, {items: [item(1), item(2)], nextCursor: `${now - 2}.${hex(2, 32)}`});
      return json(200, {items: [item(3)], nextCursor: null});
    }

    const share = /^\/api\/check\/report\/([0-9a-f]{32})\/share$/.exec(path);
    if (share) {
      const id = share[1]!;
      if (method === 'POST') {
        const text = String(init?.body);
        if (!signedBy(tag, headers, text) || text !== JSON.stringify({owner: identity})) {
          return json(401, {error: 'unauthorised', message: 'Invalid signature.'});
        }
        shared.set(id, true);
        const token = 'T'.repeat(43);
        return json(200, {id, token, url: `${API}/check/report/${id}#t=${token}`, sharedAt: now});
      }
      if (method === 'DELETE') {
        if (!signedBy(tag, headers, '') || u.searchParams.get('identity') !== identity) {
          return json(401, {error: 'unauthorised', message: 'Invalid signature.'});
        }
        shared.set(id, false);
        return json(200, {id, shared: false});
      }
    }

    const one = /^\/api\/check\/report\/([0-9a-f]{32})$/.exec(path);
    if (one) {
      if (!signedBy(tag, headers, '') || u.searchParams.get('identity') !== identity) {
        return json(401, {error: 'unauthorised', message: 'Invalid signature.'});
      }
      const run = [...runs.values()].find((r) => r.id === one[1]);
      if (!run) return json(404, {error: 'not_found', message: 'No such report.'});
      return json(200, {...run.body, shared: shared.get(run.id) === true});
    }

    return json(404, {error: 'not_found', message: 'No such route.'});
  }) as unknown as typeof fetch;

  return {
    calls,
    holdsTx,
    ledger,
    trongrid,
    proxied,
    get quotes() {
      return quoteCount;
    },
    get runPosts() {
      return runPosts;
    },
    get captures() {
      return captures;
    },
    restore() {
      globalThis.fetch = original;
    },
  };
}

async function rejects<T extends Error>(p: Promise<unknown>, cls: new (...a: never[]) => T): Promise<T> {
  try {
    await p;
  } catch (e) {
    assert.ok(e instanceof cls, `expected ${cls.name}, got ${(e as Error)?.constructor?.name}: ${(e as Error)?.message}`);
    return e as T;
  }
  assert.fail(`expected ${cls.name}, but it resolved`);
}

// ─── checkWallet ─────────────────────────────────────────────────────────

test('basic happy path: quote, read, owner-signed holdService, POST /api/check, typed result', async () => {
  const w = world();
  try {
    const stages: string[] = [];
    const result = await client().checkWallet({address: ADDRESS, fetchOptions: FAST, onProgress: (p) => stages.push(p.stage)});
    assert.equal(result.id, hex(1, 32));
    assert.equal(result.score, 72);
    assert.equal(result.band, 'normal');
    assert.equal(result.depth, 'basic');
    assert.equal(result.price, 100);
    assert.equal(result.charged, true);
    assert.equal(result.free, false);
    assert.equal(result.cached, false);
    assert.equal(result.older, false);
    assert.equal(result.share, null);
    assert.equal(result.disclaimer, WALLET_CHECK_DISCLAIMER);
    assert.equal(result.report.writer.headline, 'A personal wallet with steady activity.');
    assert.match(result.ref, /^c1\.bs00\./);
    assert.deepEqual([...new Set(stages)], ['quote', 'read', 'hold', 'check']);

    // The quote is signed and names the identity; basic sends depth only.
    const quote = w.calls.find((c) => c.url.includes('/api/check/quote'))!;
    assert.equal(new URL(quote.url).searchParams.get('depth'), 'basic');

    // The hold: exactly what Varnir.Plans runHoldService reads.
    assert.equal(w.holdsTx.length, 1);
    const tx = w.holdsTx[0];
    assert.equal(tx.$tx.$contract, `${PLANS}@1`);
    assert.equal(tx.$tx.$entry, 'holdService');
    assert.equal(tx.$tx.$namespace, 'varnir');
    assert.deepEqual(tx.$tx.$r, {config: PLANS_CONFIG});
    assert.deepEqual(tx.$tx.$o, {});
    const owner = tx.$tx.$i.owner;
    assert.deepEqual(Object.keys(owner), ['$stream', 'service', 'priceKeys', 'credits', 'ref', 'notAfter']);
    assert.equal(owner.$stream, identity);
    assert.equal(owner.service, 'check');
    assert.deepEqual(owner.priceKeys, ['check.basic']);
    assert.equal(owner.credits, 100);
    assert.equal(owner.ref, result.ref);
    assert.ok(Number.isSafeInteger(owner.notAfter));
    assert.ok(verifyPayload(tx.$tx, tx.$sigs[identity], own.publicKeyHex), 'hold signed by the identity key');
    assert.equal(w.ledger.balance, 900);
    assert.equal(w.captures, 1);

    // The POST body: the upload the engine validates.
    const post = w.calls.find((c) => c.url === `${API}/api/check`)!;
    const body = JSON.parse(post.body!);
    assert.equal(body.depth, 'basic');
    assert.equal(body.upload.v, 1);
    assert.equal(body.upload.chain, 'tron');
    assert.equal(body.upload.transfers.length, 3);
    assert.equal(body.upload.partial, false);
  } finally {
    w.restore();
  }
});

test('deep: re-quotes at the size and signer add-on the read found, then holds that price', async () => {
  const w = world({transfers: 1200, multiKey: true});
  try {
    const result = await client().checkWallet({address: ADDRESS, depth: 'deep', fetchOptions: FAST});
    assert.equal(result.depth, 'deep');
    assert.equal(result.price, 600);
    assert.equal(w.quotes, 2, 'a first quote (small) to guard the price, then the real one');
    const quotes = w.calls.filter((c) => c.url.includes('/api/check/quote')).map((c) => new URL(c.url).searchParams);
    assert.equal(quotes[1]!.get('size'), 'medium');
    assert.equal(quotes[1]!.get('multisig'), '1');
    assert.deepEqual(w.holdsTx[0].$tx.$i.owner.priceKeys, ['check.deep.m', 'check.addon.signers']);
    assert.equal(w.holdsTx[0].$tx.$i.owner.credits, 600);
    const body = JSON.parse(w.calls.find((c) => c.url === `${API}/api/check`)!.body!);
    assert.equal(body.upload.depth, 'deep');
    assert.equal(body.upload.transfers.length, 1200);
  } finally {
    w.restore();
  }
});

test('maxPrice: refused before any chain read or hold when the quote is above it', async () => {
  const w = world();
  try {
    const err = await rejects(client().checkWallet({address: ADDRESS, maxPrice: 50, fetchOptions: FAST}), PriceTooHighError);
    assert.equal(err.code, 'PRICE_TOO_HIGH');
    assert.equal(err.price, 100);
    assert.equal(err.maxPrice, 50);
    assert.equal(err.retryable, false);
    assert.equal(w.trongrid.length, 0);
    assert.equal(w.holdsTx.length, 0);
    assert.equal(w.runPosts, 0);
  } finally {
    w.restore();
  }
});

test('maxPrice: a deep re-quote above it is refused after the read, before the hold', async () => {
  const w = world({transfers: 1200, multiKey: true});
  try {
    const err = await rejects(client().checkWallet({address: ADDRESS, depth: 'deep', maxPrice: 550, fetchOptions: FAST}), PriceTooHighError);
    assert.equal(err.price, 600);
    assert.ok(w.trongrid.length > 0);
    assert.equal(w.holdsTx.length, 0);
    assert.equal(w.runPosts, 0);
  } finally {
    w.restore();
  }
});

test('a free check takes no hold', async () => {
  const w = world({freeEligible: true});
  try {
    const result = await client().checkWallet({address: ADDRESS, maxPrice: 1, fetchOptions: FAST});
    assert.equal(result.free, true);
    assert.equal(result.price, 0);
    assert.equal(w.holdsTx.length, 0);
  } finally {
    w.restore();
  }
});

test('insufficient credits: the ledger refuses the hold, nothing is posted', async () => {
  const w = world({balance: 50});
  try {
    const err = await rejects(client().checkWallet({address: ADDRESS, fetchOptions: FAST}), InsufficientCreditsError);
    assert.equal(err.code, 'INSUFFICIENT_CREDITS');
    assert.equal(err.retry, 'never');
    assert.ok(err instanceof VarnirError && err instanceof WalletCheckError);
    assert.equal(w.runPosts, 0);
  } finally {
    w.restore();
  }
});

test('quote expired: the backend refusal and the ledger refusal both map to QuoteExpiredError', async () => {
  let w = world({runRefusal: [409, {error: 'quote_expired', message: 'This quote has expired. Get a new one.'}]});
  try {
    const err = await rejects(client().checkWallet({address: ADDRESS, fetchOptions: FAST}), QuoteExpiredError);
    assert.equal(err.serverCode, 'quote_expired');
    assert.equal(err.status, 409);
    assert.equal(err.retry, 'new-quote');
  } finally {
    w.restore();
  }
  w = world({holdRefusal: 'Plans - hold request expired'});
  try {
    await rejects(client().checkWallet({address: ADDRESS, fetchOptions: FAST}), QuoteExpiredError);
    assert.equal(w.runPosts, 0);
  } finally {
    w.restore();
  }
});

test('the other refusals map to their typed errors', async () => {
  const cases: Array<[number, Json, new (...a: never[]) => WalletCheckError, string]> = [
    [503, {error: 'paused', message: 'Checks are paused.'}, WalletCheckNotEnabledError, 'CHECK_NOT_ENABLED'],
    [403, {error: 'plan_not_allowed', message: 'Deep dive needs a paid plan.'}, WalletCheckNotEnabledError, 'CHECK_NOT_ENABLED'],
    [429, {error: 'rate_limited', message: 'Too many checks from here.'}, RateLimitedError, 'RATE_LIMITED'],
    [422, {error: 'data_mismatch', message: "The data your device read doesn't match the chain.", reasons: ['balance']}, UploadRejectedError, 'UPLOAD_REJECTED'],
    [409, {error: 'hold_mismatch', message: "The hold doesn't match."}, HoldRejectedError, 'HOLD_REJECTED'],
    [402, {error: 'payment_failed', message: "Couldn't take payment; nothing was charged."}, HoldRejectedError, 'HOLD_REJECTED'],
    [502, {error: 'writer_failed', message: "Couldn't write the report."}, WalletCheckUnavailableError, 'CHECK_UNAVAILABLE'],
    [503, {error: 'busy', message: 'Checks are busy today.'}, WalletCheckUnavailableError, 'CHECK_UNAVAILABLE'],
  ];
  for (const [status, body, cls, code] of cases) {
    const w = world({runRefusal: [status, body]});
    try {
      const err = await rejects(client().checkWallet({address: ADDRESS, fetchOptions: FAST}), cls);
      assert.equal(err.code, code, body.error);
      assert.equal(err.serverCode, body.error);
      assert.match(err.ref ?? '', /^c1\./, 'every refusal after the quote names the ref');
    } finally {
      w.restore();
    }
  }
  // Retry guidance: rate limits and outages are worth retrying with the same ref.
  const w = world({runRefusal: [429, {error: 'rate_limited', message: 'Too many.'}]});
  try {
    const err = await rejects(client().checkWallet({address: ADDRESS, fetchOptions: FAST}), RateLimitedError);
    assert.equal(err.retryable, true);
    assert.equal(err.retry, 'same-ref');
  } finally {
    w.restore();
  }
});

test('charge pending: 202 throws ChargePendingError carrying the id, the ref and the result; the same ref settles it', async () => {
  const w = world({chargePendingOnce: true});
  try {
    const err = await rejects(client().checkWallet({address: ADDRESS, fetchOptions: FAST}), ChargePendingError);
    assert.equal(err.code, 'CHARGE_PENDING');
    assert.equal(err.id, hex(1, 32));
    assert.equal(err.result.chargePending, true);
    assert.equal(err.retry, 'same-ref');
    const again = await client().checkWallet({address: ADDRESS, ref: err.ref, fetchOptions: FAST});
    assert.equal(again.id, err.id);
    assert.equal(again.charged, true);
    assert.equal(w.holdsTx.length, 1, 'no second hold');
    assert.equal(w.ledger.balance, 900);
  } finally {
    w.restore();
  }
});

test('idempotent retry: an answer lost to a timeout, retried with the same ref, charges once', async () => {
  const w = world({loseFirstRunAnswer: true});
  try {
    const err = await rejects(client().checkWallet({address: ADDRESS, fetchOptions: FAST}), WalletCheckUnavailableError);
    assert.equal(err.retry, 'same-ref');
    assert.ok(err.ref);
    const result = await client().checkWallet({address: ADDRESS, ref: err.ref, fetchOptions: FAST});
    assert.equal(result.id, hex(1, 32));
    assert.equal(result.ref, err.ref);
    assert.equal(w.holdsTx.length, 1, 'the retry posted first and found the run: no second hold');
    assert.equal(w.captures, 1);
    assert.equal(w.ledger.balance, 900, 'charged once');
  } finally {
    w.restore();
  }
});

test('a retry with a ref whose hold never landed places it with the same ref', async () => {
  const w = world();
  try {
    const quote = await client().quoteWalletCheck({depth: 'basic'});
    const result = await client().checkWallet({address: ADDRESS, ref: quote.ref, fetchOptions: FAST});
    assert.equal(result.ref, quote.ref);
    assert.equal(w.holdsTx.length, 1);
    assert.equal(w.holdsTx[0].$tx.$i.owner.ref, quote.ref);
    assert.equal(w.holdsTx[0].$tx.$i.owner.notAfter, quote.notAfter, "the ref's own notAfter");
    assert.equal(w.ledger.balance, 900);
  } finally {
    w.restore();
  }
});

test('abort: an aborted check rejects with AbortError and places no hold', async () => {
  const w = world({transfers: 600});
  try {
    const controller = new AbortController();
    let seen = 0;
    const p = client().checkWallet({
      address: ADDRESS,
      signal: controller.signal,
      fetchOptions: FAST,
      onProgress: (p) => {
        if (p.stage === 'read' && ++seen === 2) controller.abort();
      },
    });
    await assert.rejects(p, (e: Error) => e.name === 'AbortError');
    assert.equal(w.holdsTx.length, 0);
    assert.equal(w.runPosts, 0);
    // Already aborted: nothing at all is sent.
    const before = w.calls.length;
    await assert.rejects(client().checkWallet({address: ADDRESS, signal: controller.signal}), (e: Error) => e.name === 'AbortError');
    assert.equal(w.calls.length, before);
  } finally {
    w.restore();
  }
});

test('proxy fallback: a TronGrid 429 switches the read to the signed /api/check/chain proxy', async () => {
  const w = world({transfers: 300, trongrid429: '/transactions/trc20'});
  try {
    const result = await client().checkWallet({address: ADDRESS, fetchOptions: FAST});
    assert.equal(result.charged, true);
    assert.ok(w.proxied.length >= 2, 'both transfer pages came through the proxy');
    for (const url of w.proxied) {
      const u = new URL(url);
      assert.ok(u.pathname.startsWith('/api/check/chain/v1/accounts/'));
      assert.equal(u.searchParams.get('identity'), identity);
    }
    const body = JSON.parse(w.calls.find((c) => c.url === `${API}/api/check`)!.body!);
    assert.equal(body.upload.transfers.length, 300, 'the next link was followed through the proxy');
    assert.equal(body.upload.partial, false);
  } finally {
    w.restore();
  }
});

test('validation: a bad address, chain, depth, maxPrice or ref is refused before any request', async () => {
  const w = world();
  try {
    const bad: Json[] = [
      {address: 'TNotAnAddressAtAllxxxxxxxxxxxxxxxxx'},
      {address: ADDRESS.slice(0, -1) + (ADDRESS.endsWith('a') ? 'b' : 'a')},
      {address: ADDRESS, chain: 'eth'},
      {address: ADDRESS, depth: 'full'},
      {address: ADDRESS, maxPrice: 0},
      {address: ADDRESS, maxPrice: 1.5},
      {address: ADDRESS, ref: 'not a ref'},
      {address: ADDRESS, depth: 'deep', ref: 'c1.bs00.abc.' + 'A'.repeat(22) + '.' + 'B'.repeat(22)},
    ];
    for (const opts of bad) {
      await assert.rejects(client().checkWallet(opts), (e: VarnirError) => e.code === 'VALIDATION', JSON.stringify(opts));
    }
    assert.equal(w.calls.length, 0);
  } finally {
    w.restore();
  }
});

test('no Plans ids for the network: NotEnabled before any request', async () => {
  const w = world();
  try {
    const c = new VarnirClient({
      network: 'testnet',
      identity,
      privateKeyHex: own.privateKeyHex,
      endpoints: {gateways: ['http://g.invalid'], ledgerNodes: [NODE], apiBaseUrl: API, contracts: {plans: '', plansConfig: ''}},
    });
    await rejects(c.checkWallet({address: ADDRESS}), WalletCheckNotEnabledError);
    assert.equal(w.calls.length, 0);
  } finally {
    w.restore();
  }
});

// ─── strict parsing ─────────────────────────────────────────────────────

test('malformed answers are rejected, never trusted', async () => {
  const quoteBreaks: Array<(b: Json) => Json> = [
    (b) => ({...b, ref: undefined}),
    (b) => ({...b, price: '100'}),
    (b) => ({...b, price: 99}), // not the breakdown's sum
    (b) => ({...b, priceKeys: ['check.deep.m']}), // not what was asked
    (b) => ({...b, notAfter: -1}),
    (b) => ({...b, freeEligible: 'yes'}),
    (b) => null,
  ];
  for (const quoteBody of quoteBreaks) {
    const w = world({quoteBody});
    try {
      await rejects(client().checkWallet({address: ADDRESS, fetchOptions: FAST}), WalletCheckUnavailableError);
      assert.equal(w.holdsTx.length, 0);
    } finally {
      w.restore();
    }
  }
  const runBreaks: Array<(b: Json) => Json> = [
    (b) => ({...b, score: 'high'}),
    (b) => ({...b, score: 140}),
    (b) => ({...b, id: 'xyz'}),
    (b) => ({...b, report: {...b.report, address: CP}}), // a report about another address
    (b) => ({...b, report: {...b.report, score: {...b.report.score, value: 10}}}), // disagrees with the score
    (b) => ({...b, disclaimer: ''}),
    (b) => ({...b, charged: 'true'}),
    (b) => ({...b, report: null}),
    (b) => ({...b, verificationNote: 7}),
  ];
  for (const runBody of runBreaks) {
    const w = world({runBody});
    try {
      const err = await rejects(client().checkWallet({address: ADDRESS, fetchOptions: FAST}), WalletCheckUnavailableError);
      assert.equal(err.serverCode, 'malformed_response');
      assert.equal(err.retry, 'same-ref');
    } finally {
      w.restore();
    }
  }
});

// ─── companions ─────────────────────────────────────────────────────────

test('quoteWalletCheck: signed GET with the depth, size and add-ons', async () => {
  const w = world();
  try {
    const q = await client().quoteWalletCheck({depth: 'deep', size: 'large', premium: true});
    assert.deepEqual(q.priceKeys, ['check.deep.l', 'check.addon.opus']);
    assert.equal(q.price, 1000);
    assert.equal(q.freeEligible, false);
    const u = new URL(w.calls[0]!.url);
    assert.equal(u.searchParams.get('size'), 'large');
    assert.equal(u.searchParams.get('premium'), '1');
    assert.equal(u.searchParams.get('identity'), identity);
  } finally {
    w.restore();
  }
});

test('getWalletCheck: the owner view, null when there is none', async () => {
  const w = world();
  try {
    const c = client();
    const made = await c.checkWallet({address: ADDRESS, fetchOptions: FAST});
    const got = await c.getWalletCheck(made.id);
    assert.ok(got);
    assert.equal(got.id, made.id);
    assert.equal(got.shared, false);
    assert.equal(await c.getWalletCheck(hex(99, 32)), null);
    await assert.rejects(c.getWalletCheck('nope'), (e: VarnirError) => e.code === 'VALIDATION');
  } finally {
    w.restore();
  }
});

test('shareWalletCheck / revokeWalletCheckShare: signed POST {owner} and signed DELETE', async () => {
  const w = world();
  try {
    const c = client();
    const made = await c.checkWallet({address: ADDRESS, fetchOptions: FAST});
    const share = await c.shareWalletCheck(made.id);
    assert.equal(share.id, made.id);
    assert.equal(share.token.length, 43);
    assert.ok(share.url.includes(`/check/report/${made.id}#t=`));
    assert.equal((await c.getWalletCheck(made.id))!.shared, true);
    await c.revokeWalletCheckShare(made.id);
    assert.equal((await c.getWalletCheck(made.id))!.shared, false);
    const del = w.calls.find((x) => x.method === 'DELETE')!;
    assert.equal(new URL(del.url).searchParams.get('identity'), identity);
  } finally {
    w.restore();
  }
});

test('listWalletChecks: pages by nextCursor', async () => {
  const w = world();
  try {
    const c = client();
    const first = await c.listWalletChecks({limit: 2});
    assert.equal(first.items.length, 2);
    assert.equal(first.items[0]!.score, 71);
    assert.ok(first.nextCursor);
    const second = await c.listWalletChecks({limit: 2, cursor: first.nextCursor!});
    assert.equal(second.items.length, 1);
    assert.equal(second.nextCursor, null);
    const u = new URL(w.calls[1]!.url);
    assert.equal(u.searchParams.get('cursor'), first.nextCursor);
    assert.equal(u.searchParams.get('limit'), '2');
    await assert.rejects(c.listWalletChecks({limit: 51}), (e: VarnirError) => e.code === 'VALIDATION');
    await assert.rejects(c.listWalletChecks({cursor: 'bad'}), (e: VarnirError) => e.code === 'VALIDATION');
  } finally {
    w.restore();
  }
});
