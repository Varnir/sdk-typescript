/**
 * Wallet check ("Check this wallet") for the SDK: the flow behind
 * `VarnirClient.checkWallet` and its companions, the typed result, the
 * typed errors, and strict parsing of every answer.
 *
 * Spec: the check-wallet design (§3, §9.4, §11).
 * The backend contract is the scanner's app/api/check/** (the routes) and
 * src/lib/check-api/** (run.ts holds the order and the money rules). The wire
 * contract, for the other SDKs, is documented in https://docs.varnir.site/sdk/wallet-check.
 *
 * The flow (`runWalletCheck`):
 *   validate → quote (owner-signed GET /api/check/quote) → maxPrice guard →
 *   read the chain here, from this host's IP (wallet-check-fetch.ts; the
 *   signed /api/check/chain proxy when TronGrid rate-limits) → Deep: quote
 *   again at the size the read found → maxPrice guard → sign and submit the
 *   Varnir.Plans holdService hold with the identity's own key (skipped while
 *   the check is free) → POST /api/check → the typed result.
 *
 * The ref is the idempotency key. The quote issues it; the hold and the run
 * both carry it. The ledger treats the same hold for the same ref as a no-op,
 * and the backend answers a repeat of a ref with the stored result (retrying
 * a pending capture), never a second charge. So a call that failed after the
 * quote (a timeout, a 202, an outage) is retried by passing its `ref` back:
 * `checkWallet({address, ref: err.ref})`. A retry posts first and places the
 * hold only if the backend says it is missing.
 *
 * The score is never computed here. The backend computes it; the SDK checks
 * only that the answer agrees with itself and carries it.
 */
import {VarnirError} from './errors.js';
import {
  fetchTronUpload,
  isMultiKeyAccount,
  isTronAddress,
  TRONGRID_BASE,
  type WalletCheckChain,
  type WalletCheckDepth,
  type WalletCheckFetch,
  type WalletCheckFetchOptions,
  type WalletCheckProgress,
  type WalletCheckUpload,
} from './wallet-check-fetch.js';

export type {WalletCheckChain, WalletCheckDepth, WalletCheckFetch, WalletCheckFetchOptions, WalletCheckUpload};

/**
 * Shown under every score and in every answer, verbatim (spec §12.2). The
 * backend sends it on each result; this copy is for display before a result
 * exists.
 */
export const WALLET_CHECK_DISCLAIMER =
  'The Safety Score is an automated indicator from public chain data, not a rating or advice. ' +
  'It is worked out from the public blockchain data that your device read, and it can be ' +
  'incomplete or wrong. Check for yourself before you send money.';

/** How many transfers the read found, as a Deep dive's price size: ≤1,000 small, ≤5,000 medium, else large (decision D1). */
export type WalletCheckSize = 'small' | 'medium' | 'large';

const CHAINS: readonly WalletCheckChain[] = ['tron', 'tron-nile'];
const DEPTHS: readonly WalletCheckDepth[] = ['basic', 'deep'];
const SIZES: readonly WalletCheckSize[] = ['small', 'medium', 'large'];
const HEX32 = /^[0-9a-f]{32}$/;
const HEX64 = /^[0-9a-f]{64}$/;
/** The ref format the backend issues (the scanner's check-api/ref.ts). */
const REF = /^c1\.([bd])([sml])([01])([01])\.([0-9a-z]{1,11})\.([A-Za-z0-9_-]{22})\.([A-Za-z0-9_-]{22})$/;
const CURSOR = /^[0-9]{1,16}\.[0-9a-f]{32}$/;
const PRICE_KEY = /^check\.[a-z0-9.]{1,40}$/;

// ─── public types ───────────────────────────────────────────────────────

export interface CheckWalletOptions {
  /** The TRON address to check (base58check, `T…`). Validated before anything is sent. */
  address: string;
  /** Default `'tron'`. `'tron-nile'` reads Tron's testnet (drills). */
  chain?: WalletCheckChain;
  /** Default `'basic'` (30 days). `'deep'` reads 90 days and needs a paid plan. */
  depth?: WalletCheckDepth;
  /** Deep dive only: write the report with the premium model (an add-on price). */
  premium?: boolean;
  /** Skip any stored result and write a new report. */
  refresh?: boolean;
  /**
   * The most credits this check may cost. Refused with PriceTooHighError
   * before the chain is read (and again before the hold, after a Deep dive's
   * re-quote), so nothing is held or charged. Omit for no limit.
   */
  maxPrice?: number;
  /**
   * The idempotency key: the `ref` of an earlier attempt (every error after
   * the quote carries it as `err.ref`). Retrying with it never charges twice.
   * Omit for a new check.
   */
  ref?: string;
  onProgress?: (progress: CheckWalletProgress) => void;
  /** Cancels the check. Before the hold nothing is charged; after it, see AbortError's `ref`. */
  signal?: AbortSignal;
  /** The fetch used for TronGrid reads (default: the global fetch). */
  fetch?: WalletCheckFetch;
  /** Pacing and page caps for the chain read; the defaults suit TronGrid's keyless limit. */
  fetchOptions?: Partial<WalletCheckFetchOptions>;
}

export type CheckWalletProgress =
  | {stage: 'quote'}
  | ({stage: 'read'} & WalletCheckProgress)
  | {stage: 'hold'; ref: string; credits: number}
  | {stage: 'check'; ref: string};

export interface QuoteWalletCheckOptions {
  /** Default `'basic'`. */
  depth?: WalletCheckDepth;
  /** Deep only; default `'small'`. */
  size?: WalletCheckSize;
  /** Deep only: the signer-recovery add-on (multi-key accounts). */
  multisig?: boolean;
  /** Deep only: the premium-model add-on. */
  premium?: boolean;
}

/** A price for one check, and the ref to sign into its hold. */
export interface WalletCheckQuote {
  depth: WalletCheckDepth;
  size: WalletCheckSize;
  multisig: boolean;
  premium: boolean;
  service: 'check';
  /** The Varnir.Plans price keys, in the order the hold signs them. */
  priceKeys: string[];
  breakdown: Array<{key: string; credits: number}>;
  /** Credits. */
  price: number;
  /** The most one check may cost (`check.maxCredits`). */
  cap: number;
  /** The idempotency key; see CheckWalletOptions.ref. */
  ref: string;
  /** The latest ms the hold may be placed (the hold's signed `notAfter`). */
  notAfter: number;
  holdMs: number;
  /** Whether this check would be free (no hold); null when unknown. */
  freeEligible: boolean | null;
  /** Why it is not free: basic-only, plan, locked, used, busy or ip. */
  freeReason: string | null;
  /** When `used`: the first ms of next month. */
  freeNextAt: number | null;
  disclaimer: string;
}

/** The report the backend wrote (spec §12.1). The score and disclaimer in it were inserted by code, not by a model. */
export interface WalletCheckReport {
  v: 1;
  chain: WalletCheckChain;
  address: string;
  depth: WalletCheckDepth;
  generatedAt: number;
  engineVersion: number;
  score: {
    value: number | null;
    band: {id: string; min: number; label: string} | null;
    signals: Array<{id: string; points: number; label: string; basis: 'observed' | 'inferred'}>;
    top3: Array<{id: string; points: number; label: string; basis: 'observed' | 'inferred'}>;
    confidence: 'high' | 'medium' | 'low';
    notEnoughHistory: boolean;
    scoringVersion: number;
  };
  adjustment: {points: number; reason: string; wouldBe: number | null} | null;
  writer: {
    walletType: {kind: string; confidence: 'high' | 'medium' | 'low'; why: string};
    headline: string;
    facts: Array<{text: string; basis: 'observed' | 'inferred'; refs: string[]}>;
    patterns: Array<{id: string; text: string}>;
    counterparties?: Array<{address: string; text: string}>;
    changes: Array<{text: string; ts: number}>;
    caveats: string[];
    adjust?: {points: number; reason: string};
  };
  verification: {spotChecks: number; passed: number; verified: boolean};
  disclaimer: string;
}

/**
 * One wallet check's result.
 *
 * `score` is the Safety Score, 0-100 (null when there is not enough
 * history), worked out by the backend. **It is an automated indicator from public chain data, not a
 * rating or advice**: it comes from public chain
 * data this host read, and it can be incomplete or wrong. Show `disclaimer`
 * (WALLET_CHECK_DISCLAIMER) wherever you show the score.
 */
export interface WalletCheckResult {
  /** The report id (32 hex): what getWalletCheck/shareWalletCheck take. */
  id: string;
  report: WalletCheckReport;
  score: number | null;
  /** established | normal | unusual | caution, or null. */
  band: string | null;
  /** Served from a stored result for the same address (still charged the quoted price). */
  cached: boolean;
  /** A stored result past the fresh window (shown with an "older result" note). */
  older: boolean;
  /** When the chain data behind the report was read (ms). */
  checkedAt: number | null;
  /** The report's depth (a Deep result may answer a Basic request). */
  depth: WalletCheckDepth;
  requestedDepth: WalletCheckDepth;
  /** Credits charged (0 when free). */
  price: number;
  charged: boolean;
  free: boolean;
  chargePending: boolean;
  /**
   * The spot checks against the chain all passed. They confirm the chain's
   * current balance, newest transfer and permissions only; older history is
   * as this host read it (`verificationNote` says so in words).
   */
  verified: boolean;
  /** The backend's wording of what `verified` covers, when sent. */
  verificationNote?: string;
  /** Always null on a fresh result; use shareWalletCheck for a link. */
  share: null;
  disclaimer: string;
  /** The ref this check ran under (its idempotency key). Absent on getWalletCheck. */
  ref?: string;
  /** getWalletCheck only: whether a share link is on. */
  shared?: boolean;
}

export interface WalletCheckSummary {
  id: string;
  chain: WalletCheckChain;
  address: string;
  depth: WalletCheckDepth;
  requestedDepth: WalletCheckDepth;
  score: number | null;
  band: string | null;
  /** Credits charged. */
  credits: number;
  free: boolean;
  cached: boolean;
  shared: boolean;
  status: 'charged' | 'free' | 'charge_pending';
  checkedAt: number | null;
  createdAt: number;
}

export interface WalletCheckPage {
  items: WalletCheckSummary[];
  /** Pass to listWalletChecks({cursor}) for the next page; null on the last. */
  nextCursor: string | null;
}

export interface WalletCheckShare {
  id: string;
  /** Shown once: only its hash is stored. A new share replaces the old link. */
  token: string;
  url: string;
  sharedAt: number;
}

// ─── errors ─────────────────────────────────────────────────────────────

/**
 * What to do after a WalletCheckError:
 * - `same-ref`  retry `checkWallet({..., ref: err.ref})`; never charges twice.
 * - `new-quote` start again without a ref (nothing was charged).
 * - `later`     wait (`retryAfterMs` when known), then retry.
 * - `never`     not retryable as is (fund the account, change plan, fix the request).
 */
export type WalletCheckRetry = 'same-ref' | 'new-quote' | 'later' | 'never';

export interface WalletCheckErrorDetails {
  status?: number;
  serverCode?: string;
  ref?: string;
  retry?: WalletCheckRetry;
  retryAfterMs?: number;
}

/** The base of every wallet-check error. A VarnirError, so `.code` branches as usual. */
export class WalletCheckError extends VarnirError {
  /** The HTTP status, when the backend answered. */
  readonly status?: number;
  /** The backend's own `error` code (e.g. `quote_expired`), or a client-side one (`malformed_response`, `ledger`). */
  readonly serverCode?: string;
  /** The idempotency key of the attempt, once a quote was issued. */
  readonly ref?: string;
  readonly retry: WalletCheckRetry;
  readonly retryAfterMs?: number;

  constructor(code: VarnirError['code'], message: string, details: WalletCheckErrorDetails = {}) {
    super(code, message);
    this.name = new.target.name;
    this.status = details.status;
    this.serverCode = details.serverCode;
    this.ref = details.ref;
    this.retry = details.retry ?? 'never';
    this.retryAfterMs = details.retryAfterMs;
    // Retryable here means "retry with the same ref (or after the wait)": the
    // ref makes the resend safe. VarnirError's own rule (NODE_UNREACHABLE
    // only) is about resending signed bytes, which this is not.
    (this as {retryable: boolean}).retryable = this.retry === 'same-ref' || this.retry === 'later';
  }
}

/** Checks are off: paused, not on this network, not on this plan, or no Plans ids configured. */
export class WalletCheckNotEnabledError extends WalletCheckError {
  constructor(message: string, details: WalletCheckErrorDetails = {}) {
    super('CHECK_NOT_ENABLED', message, details);
  }
}

/** The credit balance can't cover the hold. Nothing was charged. */
export class InsufficientCreditsError extends WalletCheckError {
  constructor(message: string, details: WalletCheckErrorDetails = {}) {
    super('INSUFFICIENT_CREDITS', message, {retry: 'never', ...details});
  }
}

/** The quote (its ref or its hold) is past its window, or the price moved. Start again without the ref. */
export class QuoteExpiredError extends WalletCheckError {
  constructor(message: string, details: WalletCheckErrorDetails = {}) {
    super('QUOTE_EXPIRED', message, {retry: 'new-quote', ...details});
  }
}

/** The hold was refused or doesn't match, or the payment couldn't be taken. Nothing was charged. */
export class HoldRejectedError extends WalletCheckError {
  constructor(message: string, details: WalletCheckErrorDetails = {}) {
    super('HOLD_REJECTED', message, details);
  }
}

/** The quote is above `maxPrice`. Refused before anything was held or charged. */
export class PriceTooHighError extends WalletCheckError {
  readonly price: number;
  readonly maxPrice: number;
  constructor(price: number, maxPrice: number, details: WalletCheckErrorDetails = {}) {
    super('PRICE_TOO_HIGH', `This check costs ${price} credits, above your maxPrice of ${maxPrice}. Nothing was charged.`, {
      retry: 'never',
      ...details,
    });
    this.price = price;
    this.maxPrice = maxPrice;
  }
}

/** The backend refused the chain data this host read (schema, size, or it didn't match the chain). Nothing was charged. */
export class UploadRejectedError extends WalletCheckError {
  /** The backend's validation errors or spot-check reasons, when given. */
  readonly reasons: string[];
  constructor(message: string, details: WalletCheckErrorDetails & {reasons?: string[]} = {}) {
    super('UPLOAD_REJECTED', message, {retry: 'new-quote', ...details});
    this.reasons = details.reasons ?? [];
  }
}

/** Too many requests (per IP, per identity, daily limit, or TronGrid through the proxy). */
export class RateLimitedError extends WalletCheckError {
  constructor(message: string, details: WalletCheckErrorDetails = {}) {
    super('RATE_LIMITED', message, details);
  }
}

/**
 * The report is stored but the charge is still being taken (HTTP 202). The
 * report is in `result`. Retry `checkWallet({..., ref: err.ref})`: the
 * backend retries the capture and answers the same result, never charging
 * twice. If the hold expires first it is returned and nothing is charged.
 */
export class ChargePendingError extends WalletCheckError {
  readonly id: string;
  readonly result: WalletCheckResult;
  constructor(result: WalletCheckResult, details: WalletCheckErrorDetails = {}) {
    super('CHARGE_PENDING', `The check ${result.id} is done, but the charge is still being taken. Retry with the same ref.`, {
      retry: 'same-ref',
      ...details,
    });
    this.id = result.id;
    this.result = result;
  }
}

/** The service, the ledger or the network failed, or answered something malformed. Retry with the same ref. */
export class WalletCheckUnavailableError extends WalletCheckError {
  constructor(message: string, details: WalletCheckErrorDetails = {}) {
    super('CHECK_UNAVAILABLE', message, {retry: 'same-ref', ...details});
  }
}

function malformed(what: string, ref?: string): WalletCheckUnavailableError {
  return new WalletCheckUnavailableError(`The server answered ${what} in an unexpected shape.`, {serverCode: 'malformed_response', ref});
}

function abortError(ref?: string): Error {
  const e = new Error('The check was cancelled.') as Error & {ref?: string};
  e.name = 'AbortError';
  if (ref) e.ref = ref;
  return e;
}

function isAbort(e: unknown, signal?: AbortSignal): boolean {
  return (e as Error)?.name === 'AbortError' || signal?.aborted === true;
}

/** The typed error for a backend refusal. */
export function walletCheckFailure(status: number, body: unknown, ref?: string, retryAfterMs?: number): Error {
  const b = isObj(body) ? body : {};
  const code = typeof b.error === 'string' ? b.error : 'unknown';
  const message = typeof b.message === 'string' ? b.message : typeof b.error === 'string' ? b.error : `The check service answered HTTP ${status}.`;
  const d: WalletCheckErrorDetails = {status, serverCode: code, ref};
  if (status === 429) return new RateLimitedError(message, {...d, retry: ref ? 'same-ref' : 'later', retryAfterMs});
  switch (code) {
    case 'paused':
      return new WalletCheckNotEnabledError(message, {...d, retry: 'later'});
    case 'not_enabled':
    case 'not_allowed':
    case 'plan_not_allowed':
      return new WalletCheckNotEnabledError(message, d);
    case 'busy':
      return new WalletCheckUnavailableError(message, {...d, retry: 'later'});
    case 'quote_expired':
    case 'hold_expired':
    case 'hold_settled':
    case 'ref_used':
    case 'bad_ref':
      return new QuoteExpiredError(message, d);
    case 'hold_missing':
      return new HoldRejectedError(message, {...d, retry: 'same-ref'});
    case 'hold_mismatch':
    case 'payment_failed':
      return new HoldRejectedError(message, {...d, retry: 'new-quote'});
    case 'invalid_upload':
    case 'data_mismatch':
    case 'too_large': {
      const list = Array.isArray(b.reasons) ? b.reasons : Array.isArray(b.errors) ? b.errors : [];
      return new UploadRejectedError(message, {...d, reasons: list.filter((r): r is string => typeof r === 'string').slice(0, 10)});
    }
    case 'in_progress':
      return new WalletCheckUnavailableError(message, {...d, retry: 'same-ref'});
  }
  if (status === 400 || code === 'bad_price') return new VarnirError('VALIDATION', message);
  if (status === 401) return new VarnirError('NOT_OWNER', message);
  if (status === 404) return new VarnirError('NOT_FOUND', message);
  if (status === 409 && code === 'not_shareable') return new VarnirError('VALIDATION', message);
  return new WalletCheckUnavailableError(message, d);
}

/** The typed error for a Varnir.Plans holdService refusal (or a ledger outage). */
export function holdFailure(e: unknown, ref: string): Error {
  if (!(e instanceof VarnirError)) return e as Error;
  if (e.code === 'NODE_UNREACHABLE') {
    // The hold may or may not have landed; the same ref is a no-op if it did.
    return new WalletCheckUnavailableError(e.message, {serverCode: 'ledger', ref});
  }
  const m = e.message.toLowerCase();
  const d: WalletCheckErrorDetails = {serverCode: 'ledger', ref};
  if (m.includes('not enough credits')) return new InsufficientCreditsError(e.message, d);
  if (m.includes('is switched off') || m.includes('is not open to the')) return new WalletCheckNotEnabledError(e.message, d);
  if (m.includes('hold request expired') || m.includes('too far ahead') || m.includes('do not match the current price')) {
    return new QuoteExpiredError(e.message, d);
  }
  if (m.includes('holds may be open at once')) return new RateLimitedError(e.message, {...d, retry: 'later'});
  return new HoldRejectedError(e.message, {...d, retry: 'new-quote'});
}

// ─── strict parsing ─────────────────────────────────────────────────────

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => v !== null && typeof v === 'object' && !Array.isArray(v);
const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const isMs = (v: unknown): v is number => isCount(v) && v > 0;
const isStr = (v: unknown, max = 2000): v is string => typeof v === 'string' && v.length <= max;
const isNullable = <T>(v: unknown, test: (x: unknown) => x is T): v is T | null => v === null || test(v);
const isBool = (v: unknown): v is boolean => typeof v === 'boolean';
const isScore = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 100;
const isBand = (v: unknown): v is string => typeof v === 'string' && /^[a-z][a-z-]{0,31}$/.test(v);
const isDepth = (v: unknown): v is WalletCheckDepth => DEPTHS.includes(v as WalletCheckDepth);
const isChain = (v: unknown): v is WalletCheckChain => CHAINS.includes(v as WalletCheckChain);

export function parseQuote(body: unknown, asked: Required<QuoteWalletCheckOptions>): WalletCheckQuote {
  const b = body;
  if (!isObj(b)) throw malformed('the quote');
  const ok =
    b.depth === asked.depth &&
    b.size === asked.size &&
    b.multisig === asked.multisig &&
    b.premium === asked.premium &&
    b.service === 'check' &&
    Array.isArray(b.priceKeys) &&
    b.priceKeys.length >= 1 &&
    b.priceKeys.length <= 8 &&
    b.priceKeys.every((k) => typeof k === 'string' && PRICE_KEY.test(k)) &&
    Array.isArray(b.breakdown) &&
    b.breakdown.length === b.priceKeys.length &&
    b.breakdown.every((x, i) => isObj(x) && x.key === (b.priceKeys as string[])[i] && isCount(x.credits)) &&
    isCount(b.price) &&
    b.price >= 1 &&
    (b.breakdown as Array<{credits: number}>).reduce((s, x) => s + x.credits, 0) === b.price &&
    isCount(b.cap) &&
    b.price <= b.cap &&
    typeof b.ref === 'string' &&
    REF.test(b.ref) &&
    isMs(b.notAfter) &&
    isMs(b.holdMs) &&
    isNullable(b.freeEligible, isBool) &&
    isNullable(b.freeReason, (v): v is string => isStr(v, 32)) &&
    isNullable(b.freeNextAt, isMs) &&
    isStr(b.disclaimer) &&
    b.disclaimer.length > 0;
  if (!ok) throw malformed('the quote');
  const ref = parseCheckRef(b.ref as string);
  // The ref must price what the quote says it prices.
  if (!ref || ref.depth !== asked.depth || ref.size !== asked.size || ref.multisig !== asked.multisig || ref.premium !== asked.premium) {
    throw malformed('the quote');
  }
  if (asked.depth === 'basic' && JSON.stringify(b.priceKeys) !== '["check.basic"]') throw malformed('the quote');
  if (asked.depth === 'deep' && (b.priceKeys as string[])[0] !== `check.deep.${asked.size[0]}`) throw malformed('the quote');
  return {
    depth: asked.depth,
    size: asked.size,
    multisig: asked.multisig,
    premium: asked.premium,
    service: 'check',
    priceKeys: [...(b.priceKeys as string[])],
    breakdown: (b.breakdown as Array<{key: string; credits: number}>).map((x) => ({key: x.key, credits: x.credits})),
    price: b.price as number,
    cap: b.cap as number,
    ref: b.ref as string,
    notAfter: b.notAfter as number,
    holdMs: b.holdMs as number,
    freeEligible: b.freeEligible as boolean | null,
    freeReason: b.freeReason as string | null,
    freeNextAt: b.freeNextAt as number | null,
    disclaimer: b.disclaimer as string,
  };
}

function isReport(r: unknown): r is WalletCheckReport {
  if (!isObj(r)) return false;
  const s = r.score;
  const w = r.writer;
  const v = r.verification;
  return (
    r.v === 1 &&
    isChain(r.chain) &&
    isTronAddress(r.address) &&
    isDepth(r.depth) &&
    isMs(r.generatedAt) &&
    isCount(r.engineVersion) &&
    isObj(s) &&
    isNullable(s.value, isScore) &&
    (s.band === null || (isObj(s.band) && isBand(s.band.id))) &&
    Array.isArray(s.signals) &&
    Array.isArray(s.top3) &&
    isObj(w) &&
    isObj(w.walletType) &&
    isStr(w.headline, 400) &&
    Array.isArray(w.facts) &&
    Array.isArray(w.patterns) &&
    Array.isArray(w.changes) &&
    Array.isArray(w.caveats) &&
    isObj(v) &&
    isCount(v.spotChecks) &&
    isCount(v.passed) &&
    isBool(v.verified) &&
    isStr(r.disclaimer) &&
    r.disclaimer.length > 0
  );
}

/** Parses a check answer (POST /api/check, GET /api/check/report/:id). `address` pins which address the report must be about. */
export function parseResult(body: unknown, expect: {address?: string; ref?: string; owner?: boolean} = {}): WalletCheckResult {
  const b = body;
  const bad = () => malformed('the check', expect.ref);
  if (!isObj(b)) throw bad();
  const ok =
    typeof b.id === 'string' &&
    HEX32.test(b.id) &&
    isReport(b.report) &&
    isNullable(b.score, isScore) &&
    isNullable(b.band, isBand) &&
    isBool(b.cached) &&
    isBool(b.older) &&
    isNullable(b.checkedAt, isMs) &&
    isDepth(b.depth) &&
    isDepth(b.requestedDepth) &&
    isCount(b.price) &&
    isBool(b.charged) &&
    isBool(b.free) &&
    isBool(b.chargePending) &&
    isBool(b.verified) &&
    (b.verificationNote === undefined || isStr(b.verificationNote, 400)) &&
    b.share === null &&
    isStr(b.disclaimer) &&
    b.disclaimer.length > 0 &&
    (!expect.owner || isBool(b.shared));
  if (!ok) throw bad();
  const report = b.report as WalletCheckReport;
  // The answer must agree with itself: the score and band the backend put in
  // the report are the ones it serves, and the report is about this address.
  if (report.score.value !== b.score || (report.score.band?.id ?? null) !== b.band || report.depth !== b.depth) throw bad();
  if (expect.address && report.address !== expect.address) throw bad();
  if ((b.free && b.price !== 0) || (b.charged && b.free)) throw bad();
  return {
    id: b.id as string,
    report,
    score: b.score as number | null,
    band: b.band as string | null,
    cached: b.cached as boolean,
    older: b.older as boolean,
    checkedAt: b.checkedAt as number | null,
    depth: b.depth as WalletCheckDepth,
    requestedDepth: b.requestedDepth as WalletCheckDepth,
    price: b.price as number,
    charged: b.charged as boolean,
    free: b.free as boolean,
    chargePending: b.chargePending as boolean,
    verified: b.verified as boolean,
    ...(typeof b.verificationNote === 'string' ? {verificationNote: b.verificationNote} : {}),
    share: null,
    disclaimer: b.disclaimer as string,
    ...(expect.ref ? {ref: expect.ref} : {}),
    ...(expect.owner ? {shared: b.shared as boolean} : {}),
  };
}

export function parsePage(body: unknown, limit: number): WalletCheckPage {
  if (!isObj(body) || !Array.isArray(body.items) || body.items.length > limit) throw malformed('the list');
  if (!isNullable(body.nextCursor, (v): v is string => typeof v === 'string' && CURSOR.test(v))) throw malformed('the list');
  const items = body.items.map((it): WalletCheckSummary => {
    const ok =
      isObj(it) &&
      typeof it.id === 'string' &&
      HEX32.test(it.id) &&
      isChain(it.chain) &&
      isTronAddress(it.address) &&
      isDepth(it.depth) &&
      isDepth(it.requestedDepth) &&
      isNullable(it.score, isScore) &&
      isNullable(it.band, isBand) &&
      isCount(it.credits) &&
      isBool(it.free) &&
      isBool(it.cached) &&
      isBool(it.shared) &&
      (it.status === 'charged' || it.status === 'free' || it.status === 'charge_pending') &&
      isNullable(it.checkedAt, isMs) &&
      isMs(it.createdAt);
    if (!ok) throw malformed('the list');
    const x = it as unknown as WalletCheckSummary;
    return {
      id: x.id,
      chain: x.chain,
      address: x.address,
      depth: x.depth,
      requestedDepth: x.requestedDepth,
      score: x.score,
      band: x.band,
      credits: x.credits,
      free: x.free,
      cached: x.cached,
      shared: x.shared,
      status: x.status,
      checkedAt: x.checkedAt,
      createdAt: x.createdAt,
    };
  });
  return {items, nextCursor: body.nextCursor as string | null};
}

export function parseShare(body: unknown, id: string): WalletCheckShare {
  const ok =
    isObj(body) &&
    body.id === id &&
    typeof body.token === 'string' &&
    /^[A-Za-z0-9_-]{43}$/.test(body.token) &&
    isStr(body.url, 512) &&
    /^https?:\/\//.test(body.url) &&
    isMs(body.sharedAt);
  if (!ok) throw malformed('the share link');
  return {id, token: body.token as string, url: body.url as string, sharedAt: body.sharedAt as number};
}

// ─── the ref ────────────────────────────────────────────────────────────

/** What a backend-issued ref prices, read from its public part (`c1.<code>.<notAfter base36>.<nonce>.<mac>`), or null. */
export function parseCheckRef(ref: string): (Required<QuoteWalletCheckOptions> & {notAfter: number}) | null {
  const m = REF.exec(ref);
  if (!m) return null;
  const notAfter = parseInt(m[5]!, 36);
  if (!Number.isSafeInteger(notAfter)) return null;
  return {
    depth: m[1] === 'b' ? 'basic' : 'deep',
    size: ({s: 'small', m: 'medium', l: 'large'} as const)[m[2] as 's' | 'm' | 'l'],
    multisig: m[3] === '1',
    premium: m[4] === '1',
    notAfter,
  };
}

/** A Deep dive's price size for the transfers the read found (decision D1: ≤1k / ≤5k / ≤20k in 90 days). */
export function walletCheckSize(upload: WalletCheckUpload): WalletCheckSize {
  const n = upload.transfers.length;
  return n <= 1_000 ? 'small' : n <= 5_000 ? 'medium' : 'large';
}

// ─── the flow ───────────────────────────────────────────────────────────

/** What the flow needs from the client: kept narrow so the client keeps its keys. */
export interface WalletCheckContext {
  identity: string;
  apiBaseUrl: string;
  /** X-Varnir-* headers from the identity's own key over `${routeTag}\n${ts}\n${body}`; check routes pass `${method} ${path+query}`. */
  sign(routeTag: string, bodyText: string): Record<string, string>;
  /** Signs and submits Varnir.Plans holdService; resolves with the umid, throws the ledger's refusal. */
  submitHold(owner: {service: 'check'; priceKeys: string[]; credits: number; ref: string; notAfter: number}): Promise<string>;
  /** Waits between "hold placed" and "backend sees it" retries. */
  retryDelayMs: number;
}

export interface ApiAnswer {
  status: number;
  body: unknown;
  retryAfterMs?: number;
}

/** One call to the check API. A network failure becomes WalletCheckUnavailableError carrying `ref`. */
export async function checkApi(
  ctx: WalletCheckContext,
  req: {method: 'GET' | 'POST' | 'DELETE'; path: string; body?: string; signal?: AbortSignal; ref?: string},
): Promise<ApiAnswer> {
  const bodyText = req.body ?? '';
  let res: Response;
  try {
    res = await fetch(`${ctx.apiBaseUrl}${req.path}`, {
      method: req.method,
      headers: {
        ...(req.body !== undefined ? {'content-type': 'application/json'} : {}),
        // Signed over this request's own method, path and query, exactly as sent
        // (the backend recomputes it: check-api/http.ts requestTag), so a
        // signature can't be replayed against another report or read.
        ...ctx.sign(`${req.method} ${req.path}`, bodyText),
      },
      ...(req.body !== undefined ? {body: req.body} : {}),
      ...(req.signal ? {signal: req.signal} : {}),
    });
  } catch (e) {
    if (isAbort(e, req.signal)) throw abortError(req.ref);
    throw new WalletCheckUnavailableError(`Couldn't reach the check service: ${(e as Error)?.message ?? String(e)}`, {
      serverCode: 'network',
      ref: req.ref,
    });
  }
  const body = await res.json().catch(() => null);
  const ra = Number(res.headers?.get?.('retry-after'));
  return {status: res.status, body, ...(Number.isFinite(ra) && ra > 0 ? {retryAfterMs: ra * 1000} : {})};
}

export async function quoteWalletCheck(ctx: WalletCheckContext, opts: QuoteWalletCheckOptions, signal?: AbortSignal): Promise<WalletCheckQuote> {
  const asked: Required<QuoteWalletCheckOptions> = {
    depth: opts.depth ?? 'basic',
    size: opts.size ?? 'small',
    multisig: opts.multisig ?? false,
    premium: opts.premium ?? false,
  };
  if (!isDepth(asked.depth)) throw new VarnirError('VALIDATION', "depth must be 'basic' or 'deep'.");
  if (!SIZES.includes(asked.size)) throw new VarnirError('VALIDATION', "size must be 'small', 'medium' or 'large'.");
  if (!isBool(asked.multisig) || !isBool(asked.premium)) throw new VarnirError('VALIDATION', 'multisig and premium must be true or false.');
  if (asked.depth === 'basic' && (asked.multisig || asked.premium || asked.size !== 'small')) {
    throw new VarnirError('VALIDATION', 'Size, signer recovery and the premium model are Deep dive options.');
  }
  const q = new URLSearchParams({depth: asked.depth});
  if (asked.depth === 'deep') {
    q.set('size', asked.size);
    q.set('multisig', asked.multisig ? '1' : '0');
    q.set('premium', asked.premium ? '1' : '0');
  }
  q.set('identity', ctx.identity);
  const answer = await checkApi(ctx, {method: 'GET', path: `/api/check/quote?${q}`, signal});
  if (answer.status !== 200) throw walletCheckFailure(answer.status, answer.body, undefined, answer.retryAfterMs);
  return parseQuote(answer.body, asked);
}

/**
 * Wraps the TronGrid fetch: on a 429/403 or a network error from TronGrid,
 * this and every later read go through the backend's signed proxy
 * (GET /api/check/chain/...), whose next-page links are turned back into
 * TronGrid ones so the reader's same-host rule still holds.
 */
export function withProxyFallback(
  ctx: WalletCheckContext,
  direct: WalletCheckFetch,
  chain: WalletCheckChain,
): WalletCheckFetch {
  const base = TRONGRID_BASE[chain];
  let viaProxy = false;
  const proxy: WalletCheckFetch = async (url, init) => {
    const u = new URL(url);
    const q = new URLSearchParams(u.search);
    q.set('identity', ctx.identity);
    if (chain !== 'tron') q.set('chain', chain);
    const path = `/api/check/chain${u.pathname}?${q}`;
    const res = await fetch(`${ctx.apiBaseUrl}${path}`, {
      // Signed over this read's own path and query, like every check route.
      headers: ctx.sign(`GET ${path}`, ''),
      ...(init?.signal ? {signal: init.signal} : {}),
    });
    if (!res.ok) return {ok: false, status: res.status, json: async () => null};
    const body = (await res.json().catch(() => null)) as unknown;
    if (isObj(body) && isObj(body.meta) && isObj(body.meta.links) && typeof body.meta.links.next === 'string') {
      try {
        const n = new URL(body.meta.links.next);
        const prefix = '/api/check/chain/';
        if (n.pathname.startsWith(prefix)) {
          n.searchParams.delete('chain');
          n.searchParams.delete('identity');
          body.meta.links.next = `${base}/${n.pathname.slice(prefix.length)}${n.search}`;
        } else delete body.meta.links.next;
      } catch {
        delete body.meta.links.next;
      }
    }
    return {ok: true, status: res.status, json: async () => body};
  };
  return async (url, init) => {
    if (!viaProxy) {
      try {
        const res = await direct(url, init);
        if (res.status !== 429 && res.status !== 403) return res;
      } catch (e) {
        if (isAbort(e, init?.signal)) throw e;
      }
      viaProxy = true;
    }
    return proxy(url, init);
  };
}

function validate(opts: CheckWalletOptions): void {
  const fail = (m: string) => {
    throw new VarnirError('VALIDATION', `checkWallet: ${m}`);
  };
  if (!isObj(opts)) fail('options are required.');
  if (!isTronAddress(opts.address)) fail('address must be a TRON address (base58check, starts with T).');
  if (opts.chain !== undefined && !isChain(opts.chain)) fail("chain must be 'tron' or 'tron-nile'.");
  if (opts.depth !== undefined && !isDepth(opts.depth)) fail("depth must be 'basic' or 'deep'.");
  if (opts.maxPrice !== undefined && !(Number.isSafeInteger(opts.maxPrice) && opts.maxPrice >= 1)) fail('maxPrice must be a whole number of credits, 1 or more.');
  if (opts.premium !== undefined && !isBool(opts.premium)) fail('premium must be true or false.');
  if (opts.refresh !== undefined && !isBool(opts.refresh)) fail('refresh must be true or false.');
  if (opts.ref !== undefined) {
    const r = typeof opts.ref === 'string' ? parseCheckRef(opts.ref) : null;
    if (!r) fail('ref must be the ref of an earlier check (err.ref or result.ref).');
    if (opts.depth !== undefined && r!.depth !== opts.depth) fail(`ref was quoted for a ${r!.depth} check, not ${opts.depth}.`);
    if (opts.premium !== undefined && r!.premium !== opts.premium) fail('ref was quoted with a different premium option.');
  }
  if (opts.premium && (opts.depth ?? 'basic') !== 'deep') fail('premium is a Deep dive option.');
}

/** The whole wallet check; see this file's top comment. */
export async function runWalletCheck(ctx: WalletCheckContext, opts: CheckWalletOptions): Promise<WalletCheckResult> {
  validate(opts);
  const {signal, maxPrice} = opts;
  const chain = opts.chain ?? 'tron';
  const fromRef = opts.ref !== undefined ? parseCheckRef(opts.ref) : null;
  const depth = fromRef?.depth ?? opts.depth ?? 'basic';
  const premium = fromRef?.premium ?? opts.premium ?? false;
  const progress = (p: CheckWalletProgress) => opts.onProgress?.(p);
  const checkAbort = (ref?: string) => {
    if (signal?.aborted) throw abortError(ref);
  };
  checkAbort();

  const guard = (price: number, ref?: string) => {
    if (maxPrice !== undefined && price > maxPrice) throw new PriceTooHighError(price, maxPrice, {ref});
  };

  // 1. Quote. A retry prices its own ref's request; a new Deep dive guesses
  //    small and single-key first, so an obviously-too-expensive check is
  //    refused before the chain is read.
  progress({stage: 'quote'});
  const first: Required<QuoteWalletCheckOptions> = fromRef
    ? {depth: fromRef.depth, size: fromRef.size, multisig: fromRef.multisig, premium: fromRef.premium}
    : {depth, size: 'small', multisig: false, premium};
  let quote = await quoteWalletCheck(ctx, first, signal);
  if (!fromRef && !quote.freeEligible) guard(quote.price);
  checkAbort();

  // 2. Read the chain from this host.
  let upload: WalletCheckUpload;
  try {
    upload = await fetchTronUpload(opts.address, depth, {
      fetch: withProxyFallback(ctx, opts.fetch ?? ((url, init) => fetch(url, init)), chain),
      now: () => Date.now(),
      chain,
      signal,
      options: opts.fetchOptions,
      onProgress: (p) => progress({stage: 'read', ...p}),
    });
  } catch (e) {
    if (isAbort(e, signal)) throw abortError(opts.ref);
    throw new WalletCheckUnavailableError((e as Error)?.message ?? "Couldn't read the chain.", {serverCode: 'chain_read', ref: opts.ref});
  }
  checkAbort(opts.ref);

  // 3. A new Deep dive is priced by what the read found.
  if (!fromRef && depth === 'deep') {
    const size = walletCheckSize(upload);
    const multisig = isMultiKeyAccount(upload.account);
    if (size !== quote.size || multisig !== quote.multisig) {
      quote = await quoteWalletCheck(ctx, {depth, size, multisig, premium}, signal);
    }
  }
  const ref = opts.ref ?? quote.ref;
  const notAfter = fromRef?.notAfter ?? quote.notAfter;

  let held = false;
  const hold = async () => {
    guard(quote.price, ref);
    checkAbort(ref);
    progress({stage: 'hold', ref, credits: quote.price});
    try {
      await ctx.submitHold({service: 'check', priceKeys: quote.priceKeys, credits: quote.price, ref, notAfter});
    } catch (e) {
      const mapped = holdFailure(e, ref);
      // A retry whose ref was already captured or released: the run's stored
      // answer (or its refusal) is the backend's to give.
      if (!(fromRef && e instanceof VarnirError && /was already settled/i.test(e.message))) throw mapped;
    }
    held = true;
  };

  // 4. The hold (skipped while free; a retry posts first and holds only if it must).
  if (!fromRef && !quote.freeEligible) await hold();

  // 5. Run. A missing hold is placed once; a just-placed hold may take a
  //    moment to be visible to the backend's ledger read.
  const bodyText = JSON.stringify({
    owner: ctx.identity,
    depth,
    ref,
    upload,
    ...(opts.refresh !== undefined ? {refresh: opts.refresh} : {}),
  });
  for (let attempt = 0; ; attempt++) {
    checkAbort(ref);
    progress({stage: 'check', ref});
    const answer = await checkApi(ctx, {method: 'POST', path: '/api/check', body: bodyText, signal, ref});
    if (answer.status === 200 || answer.status === 202) {
      const result = parseResult(answer.body, {address: opts.address, ref});
      if (answer.status === 202 || result.chargePending) throw new ChargePendingError(result, {status: answer.status, ref});
      return result;
    }
    const missing = answer.status === 409 && isObj(answer.body) && answer.body.error === 'hold_missing';
    if (missing && !held) {
      await hold();
      continue;
    }
    if (missing && attempt < 3) {
      await new Promise((r) => setTimeout(r, ctx.retryDelayMs * (attempt + 1)));
      continue;
    }
    throw walletCheckFailure(answer.status, answer.body, ref, answer.retryAfterMs);
  }
}

export async function listWalletChecks(ctx: WalletCheckContext, opts: {limit?: number; cursor?: string} = {}): Promise<WalletCheckPage> {
  const limit = opts.limit ?? 20;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50) throw new VarnirError('VALIDATION', 'listWalletChecks: limit must be 1 to 50.');
  if (opts.cursor !== undefined && (typeof opts.cursor !== 'string' || !CURSOR.test(opts.cursor))) {
    throw new VarnirError('VALIDATION', 'listWalletChecks: cursor must be a nextCursor from an earlier page.');
  }
  const q = new URLSearchParams({identity: ctx.identity, limit: String(limit)});
  if (opts.cursor) q.set('cursor', opts.cursor);
  const answer = await checkApi(ctx, {method: 'GET', path: `/api/check/reports?${q}`});
  if (answer.status !== 200) throw walletCheckFailure(answer.status, answer.body, undefined, answer.retryAfterMs);
  return parsePage(answer.body, limit);
}

function requireId(id: string, method: string): void {
  if (typeof id !== 'string' || !HEX32.test(id)) throw new VarnirError('VALIDATION', `${method}: id must be a check id (32 hex).`);
}

export async function getWalletCheck(ctx: WalletCheckContext, id: string): Promise<WalletCheckResult | null> {
  requireId(id, 'getWalletCheck');
  const q = new URLSearchParams({identity: ctx.identity});
  const answer = await checkApi(ctx, {method: 'GET', path: `/api/check/report/${id}?${q}`});
  if (answer.status === 404) return null;
  if (answer.status !== 200) throw walletCheckFailure(answer.status, answer.body, undefined, answer.retryAfterMs);
  const result = parseResult(answer.body, {owner: true});
  if (result.id !== id) throw malformed('the check');
  return result;
}

export async function shareWalletCheck(ctx: WalletCheckContext, id: string): Promise<WalletCheckShare> {
  requireId(id, 'shareWalletCheck');
  const answer = await checkApi(ctx, {
    method: 'POST',
    path: `/api/check/report/${id}/share`,
    body: JSON.stringify({owner: ctx.identity}),
  });
  if (answer.status !== 200) throw walletCheckFailure(answer.status, answer.body, undefined, answer.retryAfterMs);
  return parseShare(answer.body, id);
}

export async function revokeWalletCheckShare(ctx: WalletCheckContext, id: string): Promise<void> {
  requireId(id, 'revokeWalletCheckShare');
  const q = new URLSearchParams({identity: ctx.identity});
  const answer = await checkApi(ctx, {method: 'DELETE', path: `/api/check/report/${id}/share?${q}`});
  if (answer.status !== 200) throw walletCheckFailure(answer.status, answer.body, undefined, answer.retryAfterMs);
  if (!isObj(answer.body) || answer.body.id !== id || answer.body.shared !== false) throw malformed('the share change');
}

/** Whether `plans` and `plansConfig` are both set (64 hex): checks can sign their hold on this network. */
export function plansConfigured(plans: string | undefined, plansConfig: string | undefined): boolean {
  return typeof plans === 'string' && HEX64.test(plans) && typeof plansConfig === 'string' && HEX64.test(plansConfig);
}
