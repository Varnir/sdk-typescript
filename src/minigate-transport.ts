export interface MinigateTarget {
  /** Base URL of a minigate gateway, e.g. 'http://localhost:8080'. */
  baseUrl: string;
  /**
   * The most one read may take, headers and body together, in ms. Default 20 s, the same as gatewayGet's. A gateway
   * that accepts the connection and then stalls used to hold the call for ever; now it fails like any other error.
   */
  timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 20_000;

export interface WalletLookup {
  symbol: string | null;
  stream: string | null;
}

export interface L2Lookup {
  /** The L2 identity stream (bare 64-hex; a gateway before 2026-10-15 prefixed it "AS"), or false if the wallet has no L2 counterpart. */
  l2: string | false;
}

export interface Receipt {
  receipt: unknown;
  time: unknown;
  /**
   * The terminal outcome Varnir.ConfirmWithdraw writes via `setState` once a
   * withdrawal (or consolidation) settles - `false` for one that failed on
   * L1 and was refunded back onto L2 (see routes.ts's `/receipt/*` handler,
   * which sets this on every receipt it returns, not only successful ones).
   * Optional only so an older/synthetic Receipt value still type-checks;
   * runtime data from `/receipt/*` always carries it once the receipt
   * exists at all.
   */
  success?: boolean;
  /** The same terminal outcome, with its full detail. */
  confirmed?: {
    success: boolean;
    umid: string;
    /** Ms since epoch, or null. */
    date: number | null;
    gasFee?: string;
    delegated?: boolean;
  };
}

/**
 * One row of an identity's signed history: who they swapped with, what they
 * withdrew, where their deposits landed. Sourced from the scanner's
 * activity feed (the same store the explorer pages render) - NOT from any
 * chain event store. `kind`, `from`/`to` and `status` are the user-facing
 * view, and a deposit (a chain event Varnir observed rather than produced)
 * has no umid - `txHash` is its identity.
 *
 * Field names are the camelCase projection of the feed's snake_case rows
 * (from_id -> from, to_id -> to, tx_hash -> txHash, created_at -> when),
 * applied by toTransactionSummary. `amount`/`token`/`when` are the feed's
 * own values; `status` carries a third value a plain ledger view never has
 * - a refunded withdrawal is 'failed', not absent.
 */
export interface TransactionSummary {
  /** A relationship key (see the doc comment on TransactionRow.id in the feed), NOT a page/stream address. */
  id: string;
  /** 'swap' is one leg of an atomic swap - the give and take legs share a umid. */
  kind: 'l2' | 'swap' | 'withdrawal' | 'deposit';
  umid: string | null;
  network: string;
  token: string | null;
  amount: string | null;
  /** identity stream for l2/swap, signing pool-wallet for withdrawal, L1 address for deposit. */
  from: string | null;
  to: string | null;
  status: 'pending' | 'confirmed' | 'failed';
  txHash: string | null;
  /** Unix ms. */
  when: number;
}

/**
 * Gateway transport - typed fetch client against the minigate's own HTTP
 * API (the minigate's routes.ts). Covers minigate-specific business
 * logic (deposits, fees, wallet lookups) that direct-to-node access via
 * NodeTransport doesn't have any knowledge of.
 *
 * Every method here is written against an actually-read handler in
 * routes.ts, not guessed from the route name - minigate's own routes are
 * inconsistent about how they signal "not found" (some reply with a JSON
 * object with null fields, some reply with a bare string like
 * 'Invalid UMID' even on a 200 status). This transport normalizes all of
 * that to `T | null`, so callers never have to string-compare a body.
 */
export class MinigateTransport {
  constructor(private readonly target: MinigateTarget) {}

  /**
   * minigate's routes don't consistently reply with JSON on the
   * not-found/error path - some send a bare, unquoted plain-text string
   * (e.g. `/receipt/*` sends literal text `Invalid Request`, not the JSON
   * string `"Invalid Request"`) even with a 200 status, which breaks a
   * naive `res.json()` (confirmed by actually hitting it: throws
   * `SyntaxError: Unexpected token 'I'...`). Read as text first and only
   * parse as JSON if it actually looks like JSON, so a plain-text error
   * body comes back as that same string instead of throwing.
   */
  private async get(path: string): Promise<unknown> {
    // AbortController + setTimeout rather than AbortSignal.timeout, as gatewayGet does, for runtimes without it. The
    // timer stays armed through res.text(), so a stalled body is abandoned too, not only stalled headers.
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.target.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    let text: string;
    try {
      const res = await fetch(`${this.target.baseUrl.replace(/\/$/, '')}${path}`, {signal: controller.signal});
      if (!res.ok) {
        throw new Error(`minigate ${path} responded ${res.status}`);
      }
      text = await res.text();
    } finally {
      clearTimeout(timer);
    }
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }

  /** GET /wallet/{address} - resolves an L1 wallet address to its symbol and stream id. */
  async getWallet(address: string): Promise<WalletLookup | null> {
    const body = await this.get(`/wallet/${encodeURIComponent(address)}`);
    // Every live call this session returned the expected {symbol, stream}
    // shape, but get() can return a raw string for a non-JSON body (see
    // its own doc comment) - guard rather than assume, since a blind cast
    // would have let a string silently through as if it were a
    // WalletLookup (e.g. `"x".symbol` is `undefined`, not a crash).
    if (typeof body !== 'object' || body === null) return null;
    const wallet = body as WalletLookup;
    return wallet.symbol === null && wallet.stream === null ? null : wallet;
  }

  /** GET /canL2/{address} - resolves an L1 wallet address to its L2 identity stream, if any. */
  async getL2Identity(address: string): Promise<string | null> {
    const body = await this.get(`/canL2/${encodeURIComponent(address)}`);
    if (typeof body !== 'object' || body === null) return null;
    // Only a non-empty string is an id: {} (or {l2: null}) from a broken gateway was returned as undefined / null-ish.
    const l2 = (body as Partial<L2Lookup>).l2;
    return typeof l2 === 'string' && l2 !== '' ? l2 : null;
  }

  /**
   * GET /receipt/{umid} - the signed receipt for a completed CryptoTransfer
   * or Consolidate transaction. `null` if the umid doesn't resolve to one
   * of those (routes.ts replies with the bare string 'Invalid UMID' or
   * 'Invalid Request' in that case, not a 4xx - normalized here).
   */
  async getReceipt(umid: string): Promise<Receipt | null> {
    const body = await this.get(`/receipt/${encodeURIComponent(umid)}`);
    // A receipt is an object; a bare string is the "Invalid UMID" reply, and a number, boolean or array is not one.
    return typeof body === 'object' && body !== null && !Array.isArray(body) ? (body as Receipt) : null;
  }

  /**
   * GET /transactions - an identity's paginated transaction history, served
   * by the scanner's activity feed (the minigate's routes.ts's
   * /transactions handler proxies the scanner's app/api/transactions,
   * with a local sqlite cache as the fallback when the scanner is down).
   * `limit` is capped at 100 server-side regardless of what is passed.
   *
   * GONE is the historical `UnindexedFallback` ({unknown:1}): that shape was
   * the chain event store's answer on a network with nothing indexed, and
   * this route no longer reads the chain event store. The scanner feed is
   * always an array (it answers [] for an identity with no activity), and so
   * is this method - a non-array response, which would be a gateway bug, is
   * normalized to [] rather than surfaced as a union shape. The identity
   * REQUESTED is a filter, not a credential (the explorer's own route is
   * public), so passing `identity` does not "log in" - keep your own stream
   * id in the first argument for honest eyes.
   */
  async listTransactions(
    identity: string,
    from = 0,
    limit = 20,
  ): Promise<TransactionSummary[]> {
    const body = await this.get(
      `/transactions?identity=${encodeURIComponent(identity)}&from=${from}&limit=${limit}`,
    );
    if (!Array.isArray(body)) {
      return [];
    }
    // A row that is not an object (null, a number) is skipped: projecting it threw a TypeError for the whole page.
    return body
      .filter((row): row is Record<string, unknown> => typeof row === 'object' && row !== null && !Array.isArray(row))
      .map(row => toTransactionSummary(row));
  }

  /**
   * GET /d/{l1TxHash} - resolves an L1 deposit's tx hash to the umid of
   * the ActiveLedger transaction that actually processed it (Deposits.Credit
   * -> broadcastDeposits -> Varnir.Deposit's commit()), plus the depositing
   * user's own identity stream id, read out of the replayed transaction's
   * own `$tx.$i.admin.multi[0].userStream` - see routes.ts's `/d/*` handler
   * and Varnir.Deposit.ts's vote()/commit() for the shape this is built
   * from. The scanner's own deposit sighting rows (webhook sightings, pending or
   * confirmed) never carry a umid at all - this is the only way to get one,
   * live from the ledger, and only works once the deposit has actually
   * been credited (see this session's DAP/BN-serialization fixes for what
   * used to silently prevent that).
   *
   * `null` on anything unexpected (not yet credited, a consolidation batch
   * - a different shape this deliberately doesn't try to handle - or
   * minigate/the ledger unreachable) rather than throwing, since every
   * call site treats "no umid yet" as a normal, common state to just not
   * show a link for.
   */
  async resolveL1Deposit(txHash: string): Promise<{umid: string; userStream: string | null} | null> {
    try {
      const body = await this.get(`/d/${encodeURIComponent(txHash)}`);
      if (typeof body !== 'object' || body === null) return null;
      const doc = body as {umid?: {$umid?: string; $tx?: {$i?: {admin?: {multi?: {userStream?: string}[]}}}}};
      const umid = doc.umid?.$umid;
      if (!umid) return null;
      const userStream = doc.umid?.$tx?.$i?.admin?.multi?.[0]?.userStream ?? null;
      return {umid, userStream};
    } catch {
      return null;
    }
  }
}

const TRANSACTION_KINDS = ['l2', 'swap', 'withdrawal', 'deposit'] as const;
const TRANSACTION_STATUSES = ['pending', 'confirmed', 'failed'] as const;

/**
 * Projects a snake_case activity-feed row (ActivityRow in the scanner's
 * lib/transactions.ts) into the SDK's camelCase TransactionSummary, using a
 * type-guard per field rather than blind casts so a field a given row doesn't
 * carry (a deposit has no umid, an l2 transfer has no txHash) falls to null
 * instead of `undefined` leaking into callers.
 */
export function toTransactionSummary(row: Record<string, unknown>): TransactionSummary {
  return {
    id: typeof row.id === 'string' ? row.id : '',
    kind: TRANSACTION_KINDS.includes(row.kind as (typeof TRANSACTION_KINDS)[number])
      ? (row.kind as TransactionSummary['kind'])
      : 'l2',
    umid: typeof row.umid === 'string' ? row.umid : null,
    network: typeof row.network === 'string' ? row.network : '',
    token: typeof row.token === 'string' ? row.token : null,
    amount: typeof row.amount === 'string' ? row.amount : null,
    from: typeof row.from_id === 'string' ? row.from_id : null,
    to: typeof row.to_id === 'string' ? row.to_id : null,
    status: TRANSACTION_STATUSES.includes(row.status as (typeof TRANSACTION_STATUSES)[number])
      ? (row.status as TransactionSummary['status'])
      : 'confirmed',
    txHash: typeof row.tx_hash === 'string' ? row.tx_hash : null,
    when: typeof row.created_at === 'number' ? row.created_at : 0,
  };
}
