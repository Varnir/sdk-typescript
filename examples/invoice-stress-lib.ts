/**
 * Pure helpers for invoice-stress.ts: argument parsing, the concurrency pool,
 * unique amounts, error classes and the latency summary. Kept apart from the
 * script so they can be tested without a network (invoice-stress-lib.test.ts).
 */

export type Mode = 'new' | 'same' | 'hybrid';
export const MODES: readonly Mode[] = ['new', 'same', 'hybrid'];

export interface StressOptions {
  modes: Mode[];
  count: number;
  concurrency: number;
  chain: string;
  currency: 'native' | 'USDT';
  /** hybrid: how many existing wallets are reused round-robin. */
  pool: number;
  /** hybrid: every Nth invoice gets a brand-new wallet instead of a reused one. */
  newEvery: number;
  /** Cancel each invoice straight after it is created, so the pending-invoices cap never fills. */
  cancel: boolean;
  json: string | null;
}

export const DEFAULTS: StressOptions = {
  modes: [...MODES],
  count: 20,
  concurrency: 4,
  chain: 'niles',
  currency: 'native',
  pool: 5,
  newEvery: 4,
  cancel: true,
  json: null,
};

export function parseArgs(argv: string[]): StressOptions {
  const options: StressOptions = {...DEFAULTS, modes: [...DEFAULTS.modes]};
  const positiveInt = (flag: string, value: string | undefined): number => {
    const n = Number(value);
    if (!Number.isInteger(n) || n < 1) throw new Error(`${flag} needs a whole number of at least 1 (got "${value}").`);
    return n;
  };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    const value = argv[i + 1];
    switch (flag) {
      case '--mode': {
        const modes = (value ?? '').split(',').map((m) => m.trim()).filter(Boolean);
        const wanted = modes.includes('all') ? [...MODES] : modes;
        const bad = wanted.filter((m) => !MODES.includes(m as Mode));
        if (wanted.length === 0 || bad.length > 0) throw new Error(`--mode takes new, same, hybrid or all (got "${value}").`);
        options.modes = wanted as Mode[];
        i++;
        break;
      }
      case '--count': options.count = positiveInt(flag, value); i++; break;
      case '--concurrency': options.concurrency = positiveInt(flag, value); i++; break;
      case '--pool': options.pool = positiveInt(flag, value); i++; break;
      case '--new-every': options.newEvery = positiveInt(flag, value); i++; break;
      case '--chain':
        if (!value) throw new Error('--chain needs a chain, e.g. niles or sep.');
        options.chain = value; i++;
        break;
      case '--currency':
        if (value !== 'native' && value !== 'USDT') throw new Error(`--currency takes native or USDT (got "${value}").`);
        options.currency = value; i++;
        break;
      case '--keep': options.cancel = false; break;
      case '--json':
        if (!value) throw new Error('--json needs a file path.');
        options.json = value; i++;
        break;
      default:
        throw new Error(`Unknown option "${flag}". See the comment at the top of invoice-stress.ts.`);
    }
  }
  return options;
}

/**
 * A distinct amount for each invoice in a run. The salt keeps a run clear of
 * invoices an earlier run left open on the same wallet (the scanner refuses a
 * second open invoice for the same amount on one wallet).
 */
export function uniqueAmount(salt: number, index: number): string {
  return `${100 + index}.${String(salt).padStart(3, '0')}`;
}

/** Whether invoice `index` (0-based) in hybrid mode gets a new wallet. */
export function hybridWantsNewWallet(index: number, newEvery: number): boolean {
  return (index + 1) % newEvery === 0;
}

/** Runs `worker` over 0..count-1 with at most `concurrency` in flight; results keep their index order. */
export async function runPool<T>(count: number, concurrency: number, worker: (index: number) => Promise<T>): Promise<T[]> {
  const results = new Array<T>(count);
  let next = 0;
  const lanes = Array.from({length: Math.min(concurrency, count)}, async () => {
    while (next < count) {
      const index = next++;
      results[index] = await worker(index);
    }
  });
  await Promise.all(lanes);
  return results;
}

export type ErrorClass = 'PLAN_LIMIT' | 'RATE_LIMITED' | 'COLLISION' | 'WALLET_CLAIM_CLASH' | 'AUTH' | 'OTHER';

export function classifyError(error: unknown): ErrorClass {
  const code = (error as {code?: unknown} | null)?.code;
  const message = error instanceof Error ? error.message : String(error);
  if (code === 'PLAN_LIMIT') return 'PLAN_LIMIT';
  if (/\b429\b|too many requests|rate.?limit/i.test(message)) return 'RATE_LIMITED';
  if (/already exists on this wallet|already took another invoice/i.test(message)) return 'COLLISION';
  // Two parallel wallet claims handed the same pool key; the second AssignOwner loses the vote.
  if (/key already assigned/i.test(message)) return 'WALLET_CLAIM_CLASH';
  if (code === 'SCOPE_DENIED' || /\b401\b|signed request|signature/i.test(message)) return 'AUTH';
  return 'OTHER';
}

export interface Sample {
  mode: Mode;
  /** hybrid splits into reused and new wallets; the other modes have one kind each. */
  wallet: 'new' | 'reused';
  index: number;
  ms: number;
  ok: boolean;
  error?: ErrorClass;
  message?: string;
  invoiceId?: string;
  cancelMs?: number;
  cancelOk?: boolean;
}

export function percentile(sortedMs: number[], p: number): number {
  if (sortedMs.length === 0) return NaN;
  const rank = Math.ceil((p / 100) * sortedMs.length) - 1;
  return sortedMs[Math.min(sortedMs.length - 1, Math.max(0, rank))] ?? NaN;
}

export interface Summary {
  count: number;
  ok: number;
  failed: number;
  p50: number;
  p90: number;
  p99: number;
  max: number;
  mean: number;
  /** Successful invoices per second of wall time. */
  perSecond: number;
  errors: Partial<Record<ErrorClass, number>>;
}

/** Latency figures cover successful creations only; a fast refusal would flatter them. */
export function summarize(samples: Sample[], wallMs: number): Summary {
  const okMs = samples.filter((s) => s.ok).map((s) => s.ms).sort((a, b) => a - b);
  const errors: Partial<Record<ErrorClass, number>> = {};
  for (const s of samples) if (!s.ok && s.error) errors[s.error] = (errors[s.error] ?? 0) + 1;
  return {
    count: samples.length,
    ok: okMs.length,
    failed: samples.length - okMs.length,
    p50: percentile(okMs, 50),
    p90: percentile(okMs, 90),
    p99: percentile(okMs, 99),
    max: okMs[okMs.length - 1] ?? NaN,
    mean: okMs.length ? okMs.reduce((a, b) => a + b, 0) / okMs.length : NaN,
    perSecond: wallMs > 0 ? okMs.length / (wallMs / 1000) : 0,
    errors,
  };
}
