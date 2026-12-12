/**
 * signMessage / verifyMessage - Varnir's personal_sign.
 *
 * Checked for every key type an identity can hold, and against the things a
 * verifier must refuse: another message, another key, a bare payload
 * signature over the same text without the prefix, and garbage. The prefix
 * test uses the EXACT bytes, not the helper, so a change to the format shows
 * up here rather than agreeing with itself.
 *
 * Plain assertions run by tsx, same shape as the other tests here.
 */
import {
  generateKeyPair,
  MAX_SIGNED_MESSAGE_BYTES,
  signedMessageProblem,
  signedMessageText,
  signMessage,
  signPayload,
  verifyMessage,
  type VarnirKeyType,
} from '../src/index';

let failed = 0;
function check(behaviour: string, ok: boolean, detail?: string) {
  if (ok) console.log(`✔️  PASS  ${behaviour}`);
  else {
    failed++;
    console.error(`❌ FAIL  ${behaviour}${detail ? ` - ${detail}` : ''}`);
  }
}

// Non-ASCII on purpose: the length is in BYTES.
const MESSAGE = 'I control this account. — Adam, café ☕';

check(
  'the signed text is the prefix, the UTF-8 byte length, then the message',
  signedMessageText(MESSAGE) === `\x19Varnir Signed Message:\n${new TextEncoder().encode(MESSAGE).length}${MESSAGE}`,
);
check('byte length, not character length', signedMessageText('é').startsWith('\x19Varnir Signed Message:\n2'));

const TYPES: VarnirKeyType[] = ['secp256k1', 'falcon-512', 'ml-dsa-65'];
for (const type of TYPES) {
  const key = generateKeyPair(type);
  const other = generateKeyPair(type);
  const signature = signMessage(MESSAGE, key.privateKeyHex);
  check(`${type}: verifies with its own public key`, verifyMessage(MESSAGE, signature, key.publicKeyHex));
  check(`${type}: another message is refused`, !verifyMessage(`${MESSAGE}.`, signature, key.publicKeyHex));
  check(`${type}: another key is refused`, !verifyMessage(MESSAGE, signature, other.publicKeyHex));
  const bare = signPayload(MESSAGE, key.privateKeyHex);
  check(`${type}: a signature over the message without the prefix is refused`, !verifyMessage(MESSAGE, bare, key.publicKeyHex));
}

const key = generateKeyPair('secp256k1');
check('garbage signature is false, not a throw', !verifyMessage(MESSAGE, 'not base64 at all', key.publicKeyHex));
check('garbage key is false, not a throw', !verifyMessage(MESSAGE, signMessage(MESSAGE, key.privateKeyHex), 'falcon-512:'));
check('surrounding whitespace on a pasted signature is fine', verifyMessage(MESSAGE, ` ${signMessage(MESSAGE, key.privateKeyHex)}\n`, key.publicKeyHex));

check('an empty message is refused', signedMessageProblem('   ') !== null);
check('a message over the byte limit is refused', signedMessageProblem('a'.repeat(MAX_SIGNED_MESSAGE_BYTES + 1)) !== null);
check('a message at the byte limit is fine', signedMessageProblem('a'.repeat(MAX_SIGNED_MESSAGE_BYTES)) === null);
let threw = false;
try {
  signMessage('', key.privateKeyHex);
} catch {
  threw = true;
}
check('signMessage refuses an empty message rather than signing it', threw);

if (failed) {
  console.error(`\n${failed} check(s) failed`);
  process.exit(1);
}
console.log('\nAll signed-message checks passed');
