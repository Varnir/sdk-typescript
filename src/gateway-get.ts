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

export async function gatewayGet<T = unknown>(
  gatewayBaseUrls: readonly string[],
  path: string,
  options?: { timeoutMs?: number },
): Promise<T> {
  const timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const suffix = path.startsWith('/') ? path : `/${path}`;
  let lastTransportError: unknown;
  for (const baseUrl of gatewayBaseUrls) {
    try {
      const text = await getTextWithTimeout(`${baseUrl.replace(/\/$/, '')}${suffix}`, suffix, timeoutMs);
      try {
        return JSON.parse(text) as T;
      } catch {
        return text as T;
      }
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
