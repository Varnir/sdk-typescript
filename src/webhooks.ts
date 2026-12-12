/**
 * Verifying a Varnir webhook delivery - for the RECEIVER, which holds only
 * the webhook signing secret (`getWebhookSettings`), not a client or a key.
 * Nothing here needs a `VarnirClient`.
 *
 * The scheme (the sender is the scanner's webhook-security.ts):
 *
 *   X-Varnir-Timestamp: <unix seconds>
 *   X-Varnir-Signature: v1=<lowercase hex HMAC-SHA256>
 *
 * The HMAC is over the bytes of `${timestamp}.${rawBody}`, keyed with the
 * secret's UTF-8 bytes. Signing the timestamp is what stops replay: a
 * captured delivery re-sent later has a stale timestamp, and changing the
 * timestamp breaks the signature. Receivers allow `WEBHOOK_TOLERANCE_SECONDS`
 * either side of their own clock.
 *
 * `v1=` versions the scheme. The pre-timestamp scheme sent a bare hex HMAC
 * of the body alone; this verifier refuses it rather than accepting an
 * unstamped (replayable) delivery.
 *
 * HMAC comes from `@noble/hashes` (already this package's hashing
 * dependency), not Web Crypto, so verification is synchronous and runs the
 * same in Node, browsers, React Native and Workers. Varnir implements no
 * cryptography of its own here either.
 */
import {hmac} from '@noble/hashes/hmac';
import {sha256} from '@noble/hashes/sha256';
import {bytesToHex, utf8ToBytes} from '@noble/hashes/utils';

/** The delivery's unix-seconds timestamp header (lowercase; HTTP header names are case-insensitive). */
export const WEBHOOK_TIMESTAMP_HEADER = 'x-varnir-timestamp';
/** The delivery's `v1=<hex>` signature header (lowercase; HTTP header names are case-insensitive). */
export const WEBHOOK_SIGNATURE_HEADER = 'x-varnir-signature';
/** How far, in seconds, a delivery's timestamp may be from the receiver's clock, either way. */
export const WEBHOOK_TOLERANCE_SECONDS = 300;

const SIGNATURE_PREFIX = 'v1=';
/** A hex SHA-256 HMAC is exactly 64 characters. */
const SIGNATURE_HEX = /^[0-9a-f]{64}$/;
/** Unix seconds: digits only - no sign, no fraction, no exponent, no whitespace. */
const TIMESTAMP = /^\d{1,15}$/;

export interface VerifyWebhookSignatureOptions {
  /** The webhook signing secret, exactly as Varnir issued it. */
  secret: string;
  /**
   * The request body EXACTLY as received - the raw bytes, or the raw text -
   * before any JSON parsing. A re-serialised parse will not match.
   */
  body: string | Uint8Array;
  /** The `X-Varnir-Timestamp` header value; missing means invalid. */
  timestamp: string | null | undefined;
  /** The `X-Varnir-Signature` header value; missing means invalid. */
  signature: string | null | undefined;
  /** Allowed clock difference either way, in seconds. Default `WEBHOOK_TOLERANCE_SECONDS` (300). */
  toleranceSeconds?: number;
  /** The receiver's current time in ms since the epoch. Default `Date.now()`; injectable for tests. */
  nowMs?: number;
}

/**
 * Whether a webhook delivery really came from Varnir, recently. Verify
 * against the RAW body bytes exactly as received (before JSON parsing), and
 * reject the delivery - do not process it - when this returns false.
 *
 * Returns false, never throws, for: a missing timestamp or signature, a
 * signature without the `v1=` prefix, a timestamp that is not an integer
 * number of seconds, a timestamp more than `toleranceSeconds` in the past OR
 * the future, and a signature that does not match. The signature comparison
 * is constant-time over the hex.
 */
export function verifyWebhookSignature(options: VerifyWebhookSignatureOptions): boolean {
  try {
    const {secret, body, timestamp, signature} = options;
    if (typeof secret !== 'string' || secret.length === 0) return false;
    if (typeof timestamp !== 'string' || typeof signature !== 'string') return false;

    const stamp = timestamp.trim();
    if (!TIMESTAMP.test(stamp)) return false;
    const tolerance = options.toleranceSeconds ?? WEBHOOK_TOLERANCE_SECONDS;
    const nowSeconds = Math.floor((options.nowMs ?? Date.now()) / 1000);
    if (!(Math.abs(nowSeconds - Number(stamp)) <= tolerance)) return false;

    const presented = signature.trim();
    if (!presented.startsWith(SIGNATURE_PREFIX)) return false;
    const presentedHex = presented.slice(SIGNATURE_PREFIX.length).toLowerCase();
    if (!SIGNATURE_HEX.test(presentedHex)) return false;

    // The message is `${timestamp}.` followed by the body's own bytes. A byte
    // body is appended as-is, never decoded: decoding would silently rewrite
    // bytes that are not valid UTF-8 and the HMAC would stop matching.
    const prefix = utf8ToBytes(`${stamp}.`);
    const bodyBytes = typeof body === 'string' ? utf8ToBytes(body) : body;
    const message = new Uint8Array(prefix.length + bodyBytes.length);
    message.set(prefix, 0);
    message.set(bodyBytes, prefix.length);

    const expectedHex = bytesToHex(hmac(sha256, utf8ToBytes(secret), message));
    return constantTimeEqual(expectedHex, presentedHex);
  } catch {
    return false;
  }
}

/** Header values as Node's `IncomingMessage.headers`, Express's `req.headers`, or a plain object give them. */
export type WebhookHeaders =
  | Headers
  | {get(name: string): string | null}
  | Record<string, string | string[] | undefined>;

/**
 * `verifyWebhookSignature`, reading `X-Varnir-Timestamp` and
 * `X-Varnir-Signature` out of the request's headers case-insensitively.
 * Takes a Fetch `Headers` (or anything with `get`), or a plain record such as
 * Node's `req.headers`. A header that arrives more than once is treated as
 * missing. Same rules otherwise: pass the RAW body exactly as received,
 * before JSON parsing, and reject the delivery on false.
 */
export function verifyWebhookRequest(
  secret: string,
  rawBody: string | Uint8Array,
  headers: WebhookHeaders,
  options: {toleranceSeconds?: number; nowMs?: number} = {},
): boolean {
  try {
    return verifyWebhookSignature({
      secret,
      body: rawBody,
      timestamp: headerValue(headers, WEBHOOK_TIMESTAMP_HEADER),
      signature: headerValue(headers, WEBHOOK_SIGNATURE_HEADER),
      toleranceSeconds: options.toleranceSeconds,
      nowMs: options.nowMs,
    });
  } catch {
    return false;
  }
}

/** One header's value, looked up case-insensitively; null when absent or sent more than once. */
function headerValue(headers: WebhookHeaders, name: string): string | null {
  if (!headers) return null;
  if (typeof (headers as {get?: unknown}).get === 'function') {
    return (headers as {get(name: string): string | null}).get(name);
  }
  const record = headers as Record<string, string | string[] | undefined>;
  for (const key of Object.keys(record)) {
    if (key.toLowerCase() !== name) continue;
    const value = record[key];
    if (typeof value === 'string') return value;
    if (Array.isArray(value) && value.length === 1 && typeof value[0] === 'string') return value[0];
    return null;
  }
  return null;
}

/**
 * Compares two equal-length strings without an early exit, so the time taken
 * says nothing about how many leading characters matched. The length is not
 * secret (a SHA-256 hex digest is always 64 characters), so a length mismatch
 * may return early.
 */
function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let difference = 0;
  for (let i = 0; i < a.length; i++) difference |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return difference === 0;
}
