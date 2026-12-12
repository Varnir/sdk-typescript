/**
 * The wallet-check chain reader for the SDK: reads a TRON address's recent
 * history from TronGrid, from the SDK host's own IP, keyless, and builds the
 * upload `POST /api/check` takes (the check-wallet design
 * §3, §5.1, §15).
 *
 * A copy of the scanner's browser reader (check/client-fetch.ts),
 * kept byte-for-byte equivalent in what it uploads: the backend validates the
 * upload strictly and spot-checks it against the chain, so the two readers
 * must agree. Change both together (a monorepo-only test pins the
 * shape). It is a copy, not an import, because an SDK must not depend on an
 * app; it has no dependencies beyond this package's own (@noble/hashes,
 * @varnir/btc-core) and runs on Node 18+ and in browsers.
 *
 * TronGrid's keyless limit held about 1 request a second per IP when
 * measured on 2026-10-23 (3 a second on 2026-10-22), then a 2-second
 * suspension (and 403s when hammered), so every request goes through one
 * pacer that never starts more than `maxRps` requests in any second, and
 * 429/403/5xx answers back off and retry.
 *
 * Endpoints (all GET):
 *   /v1/accounts/{a}                                   account, permissions, balances
 *   /v1/accounts/{a}/transactions/trc20?contract_address=USDT&min_timestamp=…&limit=200
 *                                                      USDT transfers, newest first, paged by meta.links.next
 *   /v1/accounts/{a}/transactions/trc20?…&max_timestamp=from-1&limit=1
 *                                                      the newest transfer before the window (lifetime fact)
 *   /v1/accounts/{a}/transactions?only_from=true&min_timestamp=…&limit=200
 *                                                      native transactions sent by the address
 *   /v1/accounts/{cp}                                  one level of counterparty accounts
 *
 * Token names and symbols are dropped here and never uploaded (they are a
 * prompt-injection channel). A hard time budget (20 s Basic, 60 s Deep)
 * returns whatever was read, flagged `partial: true`. Abortable. The fetch
 * and the clock are injectable.
 */
import {hexToBytes} from '@noble/hashes/utils';
import {base58checkDecode, base58checkEncode} from '@varnir/btc-core';

/** The chains a wallet check reads. `tron-nile` is Tron's testnet (drills). */
export type WalletCheckChain = 'tron' | 'tron-nile';

/** Basic reads 30 days; Deep dive reads 90 days. */
export type WalletCheckDepth = 'basic' | 'deep';

/** The USDT contract per chain (Nile's test USDT for drills). */
export const WALLET_CHECK_USDT: Record<WalletCheckChain, string> = {
  tron: 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t',
  'tron-nile': 'TXYZopYRdj2D9XRtbG411XZZ3kM5VkAeBf',
};

export const TRONGRID_BASE: Record<WalletCheckChain, string> = {
  tron: 'https://api.trongrid.io',
  'tron-nile': 'https://nile.trongrid.io',
};

const DAY = 86_400_000;
/** The engine's score window (30 days) and how many of its top counterparties are read on both depths. */
const SCORE_WINDOW_MS = 30 * DAY;
const SCORE_COUNTERPARTIES = 5;

// ─── the upload (the shape POST /api/check validates) ─────────────────────

export interface WalletCheckPermission {
  /** 0 = owner, 2+ = active permissions. */
  id: number;
  threshold: number;
  keys: Array<{address: string; weight: number}>;
}

export interface WalletCheckUpload {
  v: 1;
  chain: WalletCheckChain;
  address: string;
  depth: WalletCheckDepth;
  /** Client ms; informational only. */
  fetched_at: number;
  window: {from: number; to: number};
  account: {
    activated: boolean;
    create_time: number | null;
    balance_sun: string;
    usdt_balance: string;
    owner: WalletCheckPermission | null;
    active: WalletCheckPermission[];
    last_before_window: number | null;
  };
  transfers: Array<{txid: string; ts: number; token: string; from: string; to: string; amount: string}>;
  outgoing_txs: Array<{
    txid: string;
    ts: number;
    type: string;
    from: string;
    to: string | null;
    amount_sun: string | null;
    ok: boolean;
    signatures: string[];
  }>;
  counterparties: Record<string, {activated: boolean; create_time: number | null}>;
  /** A page cap was hit: only the newest rows are present. */
  truncated: boolean;
  /** The time budget ran out or a request failed: data is incomplete. */
  partial: boolean;
}

type RawTransfer = WalletCheckUpload['transfers'][number];
type RawTx = WalletCheckUpload['outgoing_txs'][number];

// ─── addresses ────────────────────────────────────────────────────────────

/** True for a well-formed TRON base58check address (`T…`, 34 characters, version byte 0x41, valid checksum). */
export function isTronAddress(address: unknown): address is string {
  if (typeof address !== 'string' || address.length !== 34 || address[0] !== 'T') return false;
  try {
    const payload = base58checkDecode(address);
    return payload.length === 21 && payload[0] === 0x41;
  } catch {
    return false;
  }
}

/** "41…" hex (42 chars) → base58check. Throws on malformed hex. */
export function tronHexToBase58(hex: string): string {
  if (!/^41[0-9a-fA-F]{40}$/.test(hex)) throw new Error('not a TRON hex address');
  return base58checkEncode(hexToBytes(hex.toLowerCase()));
}

/** True when the account has more than one key on its owner or any active permission (the Deep dive signer add-on applies). */
export function isMultiKeyAccount(account: WalletCheckUpload['account']): boolean {
  return (account.owner?.keys.length ?? 0) > 1 || account.active.some((p) => p.keys.length > 1);
}

// ─── the reader ───────────────────────────────────────────────────────────

/** What `fetch` this reader needs: a GET with an optional abort signal and headers. */
export type WalletCheckFetch = (
  url: string,
  init?: {signal?: AbortSignal; headers?: Record<string, string>},
) => Promise<{ok: boolean; status: number; json(): Promise<unknown>}>;

export interface WalletCheckProgress {
  phase: 'account' | 'transfers' | 'before-window' | 'txs' | 'counterparties';
  requests: number;
  page: number;
}

export interface WalletCheckFetchOptions {
  /** Hard cap: never more than this many request starts in any second. */
  maxRps: number;
  /** The pace the read starts at (never above maxRps). */
  startRps: number;
  /** The pace falls to this after rate-limit answers. */
  minRps: number;
  /** Extra spacing on top of the 1 s window, for network jitter. */
  rpsMarginMs: number;
  budgetMs: Record<WalletCheckDepth, number>;
  windowDays: Record<WalletCheckDepth, number>;
  pages: Record<WalletCheckDepth, {transfers: number; txs: number}>;
  pageSize: number;
  maxRetries: number;
  backoffMs: number;
  /** Counterparty accounts read, by depth (the 30-day top 5 are always included). */
  counterparties: Record<WalletCheckDepth, number>;
  /** Top counterparties of the 30-day slice, read on both depths so the score matches. */
  sliceCounterparties: number;
}

export const DEFAULT_WALLET_CHECK_FETCH_OPTIONS: WalletCheckFetchOptions = {
  maxRps: 3,
  startRps: 1,
  minRps: 1,
  rpsMarginMs: 50,
  budgetMs: {basic: 20_000, deep: 60_000},
  windowDays: {basic: 30, deep: 90},
  pages: {basic: {transfers: 10, txs: 3}, deep: {transfers: 100, txs: 20}},
  pageSize: 200,
  maxRetries: 3,
  /** TronGrid suspends for 2 s; a retry at exactly 2 s was still refused live. */
  backoffMs: 2_500,
  counterparties: {basic: 5, deep: 20},
  sliceCounterparties: SCORE_COUNTERPARTIES,
};

export interface WalletCheckFetchDeps {
  fetch: WalletCheckFetch;
  /** Clock, ms. */
  now: () => number;
  /** Defaults to setTimeout. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  onProgress?: (p: WalletCheckProgress) => void;
  signal?: AbortSignal;
  chain?: WalletCheckChain;
  options?: Partial<WalletCheckFetchOptions>;
}

class OutOfTime extends Error {}

function abortError(): Error {
  const e = new Error('The check was cancelled.');
  e.name = 'AbortError';
  return e;
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortError());
    const t = setTimeout(resolve, ms);
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(t);
        reject(abortError());
      },
      {once: true},
    );
  });
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => v !== null && typeof v === 'object' && !Array.isArray(v);

/** base58 or 41-hex → base58, or null. */
function toTron(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  if (isTronAddress(v)) return v;
  if (/^41[0-9a-fA-F]{40}$/.test(v)) return tronHexToBase58(v);
  return null;
}

function digits(v: unknown): string | null {
  if (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0) return String(v);
  if (typeof v === 'string' && /^(0|[1-9][0-9]{0,39})$/.test(v)) return v;
  return null;
}

/** Reads `address`'s history for a `depth` check and returns the upload. Throws only when the account itself can't be read. */
export async function fetchTronUpload(
  address: string,
  depth: WalletCheckDepth,
  deps: WalletCheckFetchDeps,
): Promise<WalletCheckUpload> {
  if (!isTronAddress(address)) throw new Error('Not a TRON address.');
  const opt: WalletCheckFetchOptions = {...DEFAULT_WALLET_CHECK_FETCH_OPTIONS, ...deps.options};
  const chain = deps.chain ?? 'tron';
  const base = TRONGRID_BASE[chain];
  const usdt = WALLET_CHECK_USDT[chain];
  const sleep = deps.sleep ?? defaultSleep;
  const {signal} = deps;
  const started = deps.now();
  const deadline = started + opt.budgetMs[depth];
  const to = started;
  const from = to - opt.windowDays[depth] * DAY;
  const starts: number[] = [];
  let requests = 0;
  // Starts at startRps and halves on each 429/403, down to minRps. A 429
  // costs 2.5 s or more, so starting slow is faster.
  let rate = Math.min(opt.startRps, opt.maxRps);
  let partial = false;
  let truncated = false;

  const checkAbort = () => {
    if (signal?.aborted) throw abortError();
  };

  /** Waits until a request may start without breaking maxRps, within the budget. */
  const pace = async () => {
    for (;;) {
      checkAbort();
      const t = deps.now();
      if (t >= deadline) throw new OutOfTime();
      // Two rules: never maxRps starts in any (1 s + margin) window, and an
      // even gap between starts (bursting tripped the keyless limiter live).
      const recent = starts.filter((s) => s > t - 1000 - opt.rpsMarginMs);
      const last = starts[starts.length - 1];
      const gap = 1000 / rate + opt.rpsMarginMs;
      const waitWindow = recent.length < opt.maxRps ? 0 : recent[recent.length - opt.maxRps]! + 1000 + opt.rpsMarginMs - t;
      const waitGap = last === undefined ? 0 : last + gap - t;
      const wait = Math.max(waitWindow, waitGap);
      if (wait <= 0) {
        starts.push(t);
        return;
      }
      if (t + wait >= deadline) throw new OutOfTime();
      await sleep(Math.max(1, Math.ceil(wait)), signal);
    }
  };

  /** One GET with pacing and back-off. Null on a non-retryable failure. */
  const get = async (url: string, phase: WalletCheckProgress['phase'], page: number): Promise<Obj | null> => {
    for (let attempt = 0; ; attempt++) {
      await pace();
      let status = 0;
      let body: unknown = null;
      try {
        const res = await deps.fetch(url, {signal});
        status = res.status;
        if (res.ok) body = await res.json();
      } catch (e) {
        if ((e as Error)?.name === 'AbortError' || signal?.aborted) throw abortError();
        status = 0; // network error: retry
      }
      requests += 1;
      deps.onProgress?.({phase, requests, page});
      checkAbort();
      if (status >= 200 && status < 300) return isObj(body) ? body : null;
      if (status === 429 || status === 403) rate = Math.max(opt.minRps, rate / 2);
      const retryable = status === 0 || status === 429 || status === 403 || status >= 500;
      if (!retryable || attempt >= opt.maxRetries) return null;
      const wait = opt.backoffMs * 2 ** attempt;
      if (deps.now() + wait >= deadline) throw new OutOfTime();
      await sleep(wait, signal);
    }
  };

  const sameHost = (next: unknown): next is string => {
    if (typeof next !== 'string') return false;
    try {
      return new URL(next).origin === new URL(base).origin;
    } catch {
      return false;
    }
  };

  // 1. The account. Without it nothing can be said, so failure is an error.
  let accountBody: Obj | null;
  try {
    accountBody = await get(`${base}/v1/accounts/${address}`, 'account', 1);
  } catch (e) {
    if (e instanceof OutOfTime) throw new Error("Couldn't read the account in time.");
    throw e;
  }
  if (!accountBody || !Array.isArray(accountBody.data)) throw new Error("Couldn't read the account from TronGrid.");
  const account = normaliseAccount(accountBody.data[0], address, usdt);

  const transfers: RawTransfer[] = [];
  const outgoing: RawTx[] = [];
  const counterparties: WalletCheckUpload['counterparties'] = {};

  try {
    // 2. USDT transfers in the window, newest first.
    let url: string | null =
      `${base}/v1/accounts/${address}/transactions/trc20?limit=${opt.pageSize}&contract_address=${usdt}&min_timestamp=${from}`;
    const seen = new Set<string>();
    for (let page = 1; url; page++) {
      if (page > opt.pages[depth].transfers) {
        truncated = true;
        break;
      }
      const body: Obj | null = await get(url, 'transfers', page);
      if (!body || !Array.isArray(body.data)) {
        partial = true;
        break;
      }
      for (const row of body.data) {
        const t = normaliseTransfer(row, address, from, to);
        if (!t) continue;
        const key = `${t.txid}|${t.token}|${t.from}|${t.to}|${t.amount}`;
        if (seen.has(key)) continue;
        seen.add(key);
        transfers.push(t);
      }
      const next: unknown = isObj(body.meta) && isObj(body.meta.links) ? body.meta.links.next : undefined;
      if (next === undefined) url = null;
      else if (sameHost(next)) url = next;
      else {
        partial = true;
        url = null;
      }
    }

    // 3. Lifetime fact: the newest USDT transfer before the window.
    const before = await get(
      `${base}/v1/accounts/${address}/transactions/trc20?limit=1&contract_address=${usdt}&max_timestamp=${from - 1}`,
      'before-window',
      1,
    );
    if (before && Array.isArray(before.data)) {
      const ts = isObj(before.data[0]) ? before.data[0].block_timestamp : undefined;
      account.last_before_window = typeof ts === 'number' && Number.isSafeInteger(ts) && ts < from ? ts : null;
    } else partial = true;

    // 4. Native transactions sent by the address.
    url = `${base}/v1/accounts/${address}/transactions?only_from=true&limit=${opt.pageSize}&min_timestamp=${from}`;
    const seenTx = new Set<string>();
    for (let page = 1; url; page++) {
      if (page > opt.pages[depth].txs) {
        truncated = true;
        break;
      }
      const body: Obj | null = await get(url, 'txs', page);
      if (!body || !Array.isArray(body.data)) {
        partial = true;
        break;
      }
      for (const row of body.data) {
        const t = normaliseTx(row, address, from, to);
        if (!t || seenTx.has(t.txid)) continue;
        seenTx.add(t.txid);
        outgoing.push(t);
      }
      const next: unknown = isObj(body.meta) && isObj(body.meta.links) ? body.meta.links.next : undefined;
      if (next === undefined) url = null;
      else if (sameHost(next)) url = next;
      else {
        partial = true;
        url = null;
      }
    }

    // 5. One level of counterparty accounts.
    transfers.sort((a, b) => b.ts - a.ts);
    for (const cp of pickCounterparties(transfers, address, to, depth, opt)) {
      const body = await get(`${base}/v1/accounts/${cp}`, 'counterparties', 1);
      if (!body || !Array.isArray(body.data)) {
        partial = true;
        continue;
      }
      const a = body.data[0];
      const ct = isObj(a) ? a.create_time : undefined;
      counterparties[cp] = {
        activated: isObj(a),
        create_time: typeof ct === 'number' && Number.isSafeInteger(ct) && ct > 0 && ct <= to ? ct : null,
      };
    }
  } catch (e) {
    if (!(e instanceof OutOfTime)) throw e;
    partial = true;
  }

  transfers.sort((a, b) => b.ts - a.ts);
  outgoing.sort((a, b) => b.ts - a.ts);
  return {
    v: 1,
    chain,
    address,
    depth,
    fetched_at: deps.now(),
    window: {from, to},
    account,
    transfers,
    outgoing_txs: outgoing,
    counterparties,
    truncated,
    partial,
  };
}

function cmpStr(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** The engine's top-N counterparties by transfer count, ties by address (summary.ts topCounterparties). */
function topCounterparties(rows: RawTransfer[], address: string, n: number): string[] {
  const counts = new Map<string, number>();
  for (const t of rows) {
    const cp = t.from === address ? t.to : t.from;
    if (cp === address) continue;
    counts.set(cp, (counts.get(cp) ?? 0) + 1);
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || cmpStr(a[0], b[0]))
    .slice(0, n)
    .map(([cp]) => cp);
}

/**
 * The top counterparties by transfer count: the 30-day slice's top N on both
 * depths (so the score's fresh-counterparty input matches), then Deep's top N
 * over the whole window. Ties break by address, so the order is stable.
 */
function pickCounterparties(
  transfers: RawTransfer[],
  address: string,
  to: number,
  depth: WalletCheckDepth,
  opt: Pick<WalletCheckFetchOptions, 'counterparties' | 'sliceCounterparties'>,
): string[] {
  const sliceFrom = to - SCORE_WINDOW_MS;
  const out = topCounterparties(transfers.filter((t) => t.ts >= sliceFrom), address, opt.sliceCounterparties);
  if (depth === 'deep') for (const cp of topCounterparties(transfers, address, opt.counterparties.deep)) if (!out.includes(cp)) out.push(cp);
  return out.slice(0, Math.max(opt.sliceCounterparties, opt.counterparties[depth]));
}

function normalisePermission(v: unknown, id: number): WalletCheckPermission | null {
  if (!isObj(v) || !Array.isArray(v.keys)) return null;
  const keys = v.keys
    .map((k) => (isObj(k) ? {address: toTron(k.address), weight: k.weight} : null))
    .filter(
      (k): k is {address: string; weight: number} =>
        !!k && !!k.address && Number.isSafeInteger(k.weight) && (k.weight as number) >= 1,
    );
  const threshold = Number.isSafeInteger(v.threshold) && (v.threshold as number) >= 1 ? (v.threshold as number) : 1;
  const pid = Number.isSafeInteger(v.id) ? (v.id as number) : id;
  return keys.length ? {id: pid, threshold, keys: keys.slice(0, 5)} : null;
}

function normaliseAccount(a: unknown, address: string, usdt: string): WalletCheckUpload['account'] {
  if (!isObj(a)) {
    return {activated: false, create_time: null, balance_sun: '0', usdt_balance: '0', owner: null, active: [], last_before_window: null};
  }
  const self = {id: 0, threshold: 1, keys: [{address, weight: 1}]};
  const owner = normalisePermission(a.owner_permission, 0) ?? self;
  const active = Array.isArray(a.active_permission)
    ? a.active_permission
        .map((p, i) => normalisePermission(p, 2 + i))
        .filter((p): p is WalletCheckPermission => !!p)
        .slice(0, 8)
    : [];
  let usdtBalance = '0';
  if (Array.isArray(a.trc20)) {
    for (const entry of a.trc20) {
      if (isObj(entry) && Object.prototype.hasOwnProperty.call(entry, usdt)) usdtBalance = digits(entry[usdt]) ?? '0';
    }
  }
  const ct = a.create_time;
  return {
    activated: true,
    create_time: typeof ct === 'number' && Number.isSafeInteger(ct) && ct > 0 ? ct : null,
    balance_sun: digits(a.balance) ?? '0',
    usdt_balance: usdtBalance,
    owner,
    active: active.length ? active : [{...self, id: 2}],
    last_before_window: null,
  };
}

function normaliseTransfer(row: unknown, address: string, from: number, to: number): RawTransfer | null {
  if (!isObj(row) || row.type !== 'Transfer') return null;
  const txid = typeof row.transaction_id === 'string' ? row.transaction_id.toLowerCase() : '';
  const ts = row.block_timestamp;
  const token = isObj(row.token_info) ? toTron(row.token_info.address) : null;
  const f = toTron(row.from);
  const t = toTron(row.to);
  const amount = digits(row.value);
  if (!/^[0-9a-f]{64}$/.test(txid) || typeof ts !== 'number' || !Number.isSafeInteger(ts) || ts < from || ts > to) return null;
  if (!token || !f || !t || amount === null || (f !== address && t !== address)) return null;
  return {txid, ts, token, from: f, to: t, amount};
}

function normaliseTx(row: unknown, address: string, from: number, to: number): RawTx | null {
  if (!isObj(row) || !isObj(row.raw_data) || !Array.isArray(row.raw_data.contract)) return null;
  const c = row.raw_data.contract[0];
  if (!isObj(c) || typeof c.type !== 'string' || !/^[A-Za-z]{1,64}$/.test(c.type)) return null;
  const value = isObj(c.parameter) && isObj(c.parameter.value) ? c.parameter.value : {};
  const txid = typeof row.txID === 'string' ? row.txID.toLowerCase() : '';
  const ts = row.block_timestamp;
  if (!/^[0-9a-f]{64}$/.test(txid) || typeof ts !== 'number' || !Number.isSafeInteger(ts) || ts < from || ts > to) return null;
  if (toTron(value.owner_address) !== address) return null;
  const dest =
    c.type === 'TransferContract' ? toTron(value.to_address) : c.type === 'TriggerSmartContract' ? toTron(value.contract_address) : null;
  const signatures = Array.isArray(row.signature)
    ? row.signature
        .filter((s): s is string => typeof s === 'string' && /^[0-9a-fA-F]{130}$/.test(s))
        .map((s) => s.toLowerCase())
        .slice(0, 5)
    : [];
  const ret = Array.isArray(row.ret) && isObj(row.ret[0]) ? row.ret[0].contractRet : undefined;
  return {
    txid,
    ts,
    type: c.type,
    from: address,
    to: dest,
    amount_sun: c.type === 'TransferContract' ? digits(value.amount) : null,
    ok: ret === 'SUCCESS',
    signatures,
  };
}
