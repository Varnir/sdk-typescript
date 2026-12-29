/**
 * GETs a path from the first of a list of minigate gateways that answers -
 * the read-side counterpart to sendToAnyNode. Same duplication problem
 * this solved: the playground and the scanner's own console page
 * each had a version of "try each gateway in turn" before this existed.
 *
 * minigate's routes don't consistently reply with JSON on the
 * not-found/error path - some send a bare, unquoted plain-text string
 * even with a 200 status - so this reads text first and only parses as
 * JSON if it looks like JSON, matching MinigateTransport's own `get()`.
 */

const DEFAULT_TIMEOUT_MS = 20_000;

/**
 * GETs `url` and reads its whole body under ONE deadline. The timer stays armed
 * until the body is read: clearing it when fetch resolves (on the headers) left
 * a stalled or trickling body with no deadline at all, holding the socket and
 * the partial body for ever and never failing over to the next gateway.
 */
async function getTextWithTimeout(url: string, suffix: string, timeoutMs: number): Promise<string> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { signal: controller.signal });
    if (!response.ok) throw new GatewayHttpError(response.status, `gateway ${suffix} responded ${response.status}`);
    return await response.text();
  } finally {
    clearTimeout(timer);
  }
}

/**
 * An HTTP-level failure from a single gateway attempt (a non-2xx status),
 * carrying that status so a caller can tell "this gateway said 404" from any
 * other failure without parsing `.message`. Purely additive: it still extends
 * `Error` with the exact same `.message` `gatewayGet` always threw, so an
 * existing `catch (e) { e.message }` is unaffected - only a caller that reads
 * `.status` (new) sees anything different. Added for `VarnirClient.send`'s
 * address-lookup routing, which needs to distinguish "not a Varnir address"
 * (404) from a real outage.
 */
export class GatewayHttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    Object.setPrototypeOf(this, new.target.prototype);
    this.name = 'GatewayHttpError';
    this.status = status;
  }
}

/**
 * Identical gatewayGet reads already in flight, by key (gateways, path and timeout), when the host has turned sharing
 * on with `setGatewayReadSharing(true)`. A second caller asking for the same read while the first is still on the wire
 * waits on that one request instead of sending its own: the wallet popup used to read its own identity stream three
 * times at once on every open. Only the request is shared, never the answer after it: the entry is dropped the moment
 * the read settles, success or failure, so the next call always goes to the network. Each caller parses the shared
 * text itself, so no two callers hold the same object.
 *
 * Off by default, and only a browser host should turn it on: on a server (a Cloudflare Worker serving several requests
 * at once from one isolate) a promise shared across two requests is I/O on behalf of another request.
 *
 * Only paths on SHARED_READ_PREFIXES are ever shared: plain reads of ledger documents. Every other GET goes to the
 * network on its own, because some gateway GETs change state: `GET /pregen-pool/claim/...` takes a wallet out of the
 * pool, and two claims sharing one answer would hand both callers the same wallet.
 *
 * What a caller joining a read already on the wire gets:
 * - Read-after-write: the read may have started before the caller's own write landed, so its answer can predate it.
 *   A caller that has just written, or a "Check again" button, passes `{share: false}` for a fresh request.
 * - A shorter deadline: the shared request's `timeoutMs` counts from when the FIRST caller started it, so a late joiner
 *   waits at most what is left of it, never longer than its own.
 */
const inFlightReads = new Map<string, Promise<string>>();
let shareReads = false;

/** The only paths gatewayGet may share: ledger documents, read-only on every gateway. */
const SHARED_READ_PREFIXES = ['/console/stream/'] as const;

/** Lets identical concurrent gatewayGet reads share one request (see inFlightReads). The wallet extension turns it on. */
export function setGatewayReadSharing(on: boolean): void {
  shareReads = on;
}

/** The first answering gateway's body text for `suffix`, failing over in order, with the error gatewayGet throws. */
async function firstAnsweringText(gatewayBaseUrls: readonly string[], suffix: string, timeoutMs: number): Promise<string> {
  let lastTransportError: unknown;
  for (const baseUrl of gatewayBaseUrls) {
    try {
      return await getTextWithTimeout(`${baseUrl.replace(/\/$/, '')}${suffix}`, suffix, timeoutMs);
    } catch (error) {
      lastTransportError = error;
    }
  }
  const message = `None of the ${gatewayBaseUrls.length} gateways answered ${suffix}. Last error: ${
    lastTransportError instanceof Error ? lastTransportError.message : String(lastTransportError)
  }`;
  // Same message every caller has always seen - only the thrown error's
  // shape gains a `.status` when the LAST gateway's failure was a distinct
  // HTTP status (e.g. every gateway agreeing the path is a 404), so a new
  // caller can branch on that without any existing caller's behaviour changing.
  throw lastTransportError instanceof GatewayHttpError
    ? new GatewayHttpError(lastTransportError.status, message)
    : new Error(message);
}

export async function gatewayGet<T = unknown>(
  gatewayBaseUrls: readonly string[],
  path: string,
  options?: { timeoutMs?: number; /** false: never share this call, even on a shared path (see inFlightReads). */ share?: boolean },
): Promise<T> {
  const timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const suffix = path.startsWith('/') ? path : `/${path}`;
  let text: string;
  const shared = shareReads && options?.share !== false && SHARED_READ_PREFIXES.some((prefix) => suffix.startsWith(prefix));
  if (!shared) {
    text = await firstAnsweringText(gatewayBaseUrls, suffix, timeoutMs);
  } else {
    const key = JSON.stringify([gatewayBaseUrls, suffix, timeoutMs]);
    let pending = inFlightReads.get(key);
    if (!pending) {
      pending = firstAnsweringText(gatewayBaseUrls, suffix, timeoutMs).finally(() => inFlightReads.delete(key));
      inFlightReads.set(key, pending);
    }
    text = await pending;
  }
  try {
    return JSON.parse(text) as T;
  } catch {
    return text as T;
  }
}

/**
 * GETs `path` from EVERY gateway at once and resolves with the first 2xx, for a read whose answer lives on only one
 * of them: `GET /wallets/by-address/<ledger>/<address>`, where each gateway's wallet pool holds its own wallets, so a
 * 404 from one says nothing about the others. gatewayGet asks them in turn, so an address that is not a Varnir wallet
 * (every gateway 404) cost one round trip per gateway on the send review's critical path.
 *
 * - A 2xx from any gateway wins; the requests still out are aborted.
 * - Every gateway 404: a GatewayHttpError with status 404 ("not found here", definitive only once all have said it).
 * - Anything else (a timeout, a 5xx, no network) on any gateway with no 2xx: an Error without a 404 status, so a
 *   caller reads it as "could not check", never as "not found".
 * The message is gatewayGet's ("None of the N gateways answered ..."). Each request has its own `timeoutMs` deadline.
 */
export async function gatewayGetFromAny<T = unknown>(
  gatewayBaseUrls: readonly string[],
  path: string,
  options?: { timeoutMs?: number },
): Promise<T> {
  const timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const suffix = path.startsWith('/') ? path : `/${path}`;
  const controllers: AbortController[] = [];
  const attempts = gatewayBaseUrls.map(async (baseUrl) => {
    const controller = new AbortController();
    controllers.push(controller);
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetch(`${baseUrl.replace(/\/$/, '')}${suffix}`, { signal: controller.signal });
      if (!response.ok) throw new GatewayHttpError(response.status, `gateway ${suffix} responded ${response.status}`);
      return await response.text();
    } finally {
      clearTimeout(timer);
    }
  });
  let text: string;
  try {
    text = await Promise.any(attempts);
  } catch (error) {
    const errors = error instanceof AggregateError ? (error.errors as unknown[]) : [error];
    const last = errors[errors.length - 1];
    const message = `None of the ${gatewayBaseUrls.length} gateways answered ${suffix}. Last error: ${
      last instanceof Error ? last.message : String(last)
    }`;
    const allNotFound = errors.length > 0 && errors.every((e) => e instanceof GatewayHttpError && e.status === 404);
    throw allNotFound ? new GatewayHttpError(404, message) : new Error(message);
  } finally {
    for (const controller of controllers) controller.abort();
  }
  try {
    return JSON.parse(text) as T;
  } catch {
    return text as T;
  }
}

/**
 * POSTs JSON to the first gateway that answers - the write-side twin of
 * gatewayGet, with the same failover and the same tolerance for minigate
 * replying in plain text rather than JSON on an error path.
 */
export async function gatewayPost<T = unknown>(
  gatewayBaseUrls: readonly string[],
  path: string,
  body: unknown,
  options?: { timeoutMs?: number },
): Promise<T> {
  const timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const suffix = path.startsWith('/') ? path : `/${path}`;
  const payload = JSON.stringify(body);
  let lastTransportError: unknown;
  for (const baseUrl of gatewayBaseUrls) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetch(`${baseUrl.replace(/\/$/, '')}${suffix}`, {
        method: 'POST',
        // 'text/plain' deliberately, not 'application/json'. In a browser an
        // application/json POST is not a CORS "simple" request, so it triggers
        // a preflight OPTIONS - and the gateways answer no OPTIONS route, so
        // the preflight times out (CF 524) and the real POST is aborted. That
        // is exactly what silently broke the playground's L1 balance polling.
        // text/plain keeps the request "simple" (no preflight), and minigate
        // JSON.parses the body regardless of content-type, so the payload is
        // unchanged. Server-side callers are unaffected.
        headers: { 'content-type': 'text/plain' },
        body: payload,
        signal: controller.signal,
      });
      if (!response.ok) throw new Error(`gateway ${suffix} responded ${response.status}`);
      const text = await response.text();
      try {
        return JSON.parse(text) as T;
      } catch {
        return text as T;
      }
    } catch (error) {
      lastTransportError = error;
    } finally {
      clearTimeout(timer);
    }
  }
  throw new Error(
    `None of the ${gatewayBaseUrls.length} gateways answered ${suffix}. Last error: ${
      lastTransportError instanceof Error ? lastTransportError.message : String(lastTransportError)
    }`,
  );
}
