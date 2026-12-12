import {signPayload, verifyPayload} from './pq-keys.js';

/**
 * Signed messages: a person signs a short text with one of their identity's
 * keys, off-ledger, to prove they hold it. The scanner's Verified Signatures
 * page checks and publishes them.
 *
 * Modelled on EIP-191's `personal_sign` ("\x19Ethereum Signed Message:\n" +
 * length + message), which is what every Ethereum wallet and Etherscan's own
 * Verified Signatures page use, with Varnir's name in the prefix. The prefix
 * is the point: nothing a wallet signs as a message can ever also parse as a
 * ledger transaction (`JSON.stringify($tx)`, always starting with '{') or as
 * an API request (`${routeTag}\n...`, starting with an HTTP verb), so a
 * signature collected here cannot be replayed as either.
 *
 * The length is the message's UTF-8 BYTE length, as EIP-191's is, so two
 * implementations can't disagree on a message with non-ASCII in it.
 *
 * Signing goes through `signPayload`, so every key type an identity can hold
 * signs here: secp256k1 through the classical path, Falcon-512 / ML-DSA-65
 * through the SDK crypto provider. Verify with the key as the signer's wallet
 * reports it (0x-hex for secp256k1, '<type>:<base64>' for post-quantum).
 */
export const SIGNED_MESSAGE_PREFIX = '\x19Varnir Signed Message:\n';

/** A message is something a person reads before signing; this keeps it readable, and bounded. */
export const MAX_SIGNED_MESSAGE_BYTES = 2048;

function utf8Length(value: string): number {
  return new TextEncoder().encode(value).length;
}

/** The exact text a signed message's signature covers. */
export function signedMessageText(message: string): string {
  return `${SIGNED_MESSAGE_PREFIX}${utf8Length(message)}${message}`;
}

/** Why a message can't be signed, or null when it can. */
export function signedMessageProblem(message: unknown): string | null {
  if (typeof message !== 'string' || message.trim() === '') return 'Enter a message to sign.';
  if (utf8Length(message) > MAX_SIGNED_MESSAGE_BYTES) return `A signed message can be at most ${MAX_SIGNED_MESSAGE_BYTES} bytes.`;
  return null;
}

/** Signs `message` as a Varnir signed message. Returns the base64 signature. */
export function signMessage(message: string, privateKeyHex: string): string {
  const problem = signedMessageProblem(message);
  if (problem) throw new Error(problem);
  return signPayload(signedMessageText(message), privateKeyHex);
}

/**
 * True when `signatureBase64` is a Varnir signed-message signature over
 * `message` by `publicKey`. Never throws: anything malformed is false.
 *
 * This says the key signed the message, nothing more. Which identity the key
 * belongs to is a ledger question (the identity's authorities); the scanner
 * answers it.
 */
export function verifyMessage(message: string, signatureBase64: string, publicKey: string): boolean {
  if (signedMessageProblem(message) || typeof signatureBase64 !== 'string' || typeof publicKey !== 'string') return false;
  return verifyPayload(signedMessageText(message), signatureBase64.trim(), publicKey.trim());
}
