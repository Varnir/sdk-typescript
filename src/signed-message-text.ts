/**
 * A signed message's text and limits (see signed-message.ts for the scheme), without the signers: split out so code
 * that only checks a message (a wallet page parsing a request) does not load Falcon, ML-DSA and secp256k1 with it.
 * signed-message.ts re-exports all of it.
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
