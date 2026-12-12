/**
 * Recovery phrases and key derivation, re-exported from `@varnir/signing`
 * so an integration only has to install one package.
 *
 * Deliberately a subpath (`@varnir/chain-client/keys`) rather than part of
 * the main entry point, for the same reason `/node` and `/web` are
 * subpaths: `@varnir/signing` pulls in `bip39` and its full English
 * wordlist, and the main entry point is imported by consumers that only
 * ever wanted `signPayloadBase64` (the phone app, the scanner).
 * Nothing here is reimplemented - this is a re-export, not a second copy.
 */
export {
  generateRecoveryPhrase,
  derivePrivateKeyFromPhrase,
  keyPairFromPrivateKeyHex,
  isValidRecoveryPhrase,
  normalizeRecoveryPhrase,
  isPrivateKeyHex,
  RECOVERY_PHRASE_LENGTH,
} from '@varnir/signing';
export type {KeyPair} from '@varnir/signing';
