// @activeledger/sdk-web signs via @noble/curves (pure JS, no native/WebCrypto
// dependency) instead of node:crypto, so this - unlike the old
// @activeledger/sdk-based NodeTransport wallet-mobile used to import - needs
// no Node core-module polyfills (crypto, stream, process, events, assert,
// constants, util) or custom Metro resolver to run under React Native. See
// this package's README for the polyfill stack this replaced.
import {Connection, KeyHandler, TransactionHandler, KeyType} from '@activeledger/sdk-web';
import type {IBaseTransaction, IKey, ILedgerResponse} from '@activeledger/sdk-web';
import {onboardKeyTx, onboardedIdentity, stampBeforeFirstSignature} from './expiry.js';

export interface NodeTarget {
  protocol: string;
  host: string;
  port: number | string;
}

/**
 * Direct-to-node transport for browsers and React Native - same shape as
 * node-transport.ts's NodeTransport (same method names), so a caller
 * switching between them only changes the import and the class name.
 */
export class WebTransport {
  private connection: Connection;
  private keyHandler = new KeyHandler();
  private txHandler = new TransactionHandler();

  constructor(target: NodeTarget) {
    this.connection = new Connection(target.protocol, target.host, target.port);
  }

  /**
   * Generates a new local key pair. Nothing is sent to the network yet.
   *
   * Defaults to post-quantum Falcon-512 (Activeledger 4.7 / SDK 2.1.0) for
   * a brand-new identity key - pass `type` to opt into the
   * finalised-standard alternative (`KeyType.MLDSA65`) or classical
   * `KeyType.EllipticCurve` instead. This does not apply to an
   * externally-derived secp256k1 key (see `importEllipticCurveKey` below)
   * - those never go through this method.
   */
  generateKey(name: string, compressed?: boolean, type: KeyType = KeyType.Falcon512): Promise<IKey> {
    return this.keyHandler.generateKey(name, compressed, type);
  }

  /**
   * Onboards a key, assigning it an identity stream on the ledger (sets
   * `key.identity`). Not the SDK's KeyHandler.onboardKey: that one signs a
   * transaction with no `$expire`, which a 5.1 hybrid refuses (expiry.ts).
   */
  async onboardKey(key: IKey): Promise<ILedgerResponse> {
    const signed = await this.txHandler.signTransaction(onboardKeyTx(key) as IBaseTransaction, key, key.name);
    const response = await this.sendTransaction(signed);
    key.identity = onboardedIdentity(key.name, response);
    return response;
  }

  /**
   * Signs a transaction body with the given key. Does not send it. Stamps
   * `$expire` first if the body has none and nobody has signed it yet; refuses
   * a body already signed by someone else but carrying no `$expire`.
   */
  async signTransaction<T extends IBaseTransaction>(txBody: T, key: IKey): Promise<T> {
    stampBeforeFirstSignature(txBody as unknown as {$tx: {$expire?: number}; $sigs?: Record<string, unknown>});
    return this.txHandler.signTransaction(txBody, key);
  }

  /** Sends an already-signed transaction to this node. */
  sendTransaction<T extends IBaseTransaction>(tx: T): Promise<ILedgerResponse> {
    return this.txHandler.sendTransaction(tx, this.connection);
  }

  /** Signs then sends in one call - the common case. */
  async signAndSend<T extends IBaseTransaction>(
    txBody: T,
    key: IKey,
  ): Promise<ILedgerResponse> {
    const signed = await this.signTransaction(txBody, key);
    return this.sendTransaction(signed);
  }
}

/**
 * Wraps an already-derived secp256k1 key pair (e.g. from
 * the Varnir phone app's BIP32/BIP44 derivation) into an
 * `IKey` that WebTransport's signTransaction/onboardKey accept, without
 * going through KeyHandler.generateKey - for a caller that derives its own
 * key material and needs Activeledger to accept it as-is, not generate a
 * fresh one.
 *
 * `pkcs8pem` is a legacy field name (kept for compatibility with the
 * pre-split SDK's key JSON shape) - a secp256k1 IKeyHandleDetails here is
 * just a "0x"-prefixed hex string of the raw key bytes, never real PKCS8
 * PEM. See @activeledger/sdk-core's own interfaces.ts.
 *
 * `publicKeyHex` must be the COMPRESSED form (33 bytes) - what
 * wallet-mobile's own `secp256k1.getPublicKey(priv, true)` already
 * produces.
 */
export function importEllipticCurveKey(
  name: string,
  privateKeyHex: string,
  publicKeyHex: string,
): IKey {
  const strip0x = (hex: string) => (hex.startsWith('0x') ? hex.slice(2) : hex);
  return {
    key: {
      pub: {pkcs8pem: `0x${strip0x(publicKeyHex)}`},
      prv: {pkcs8pem: `0x${strip0x(privateKeyHex)}`},
    },
    type: KeyType.EllipticCurve,
    name,
  } as IKey;
}

export {KeyType};
export type {IBaseTransaction, IKey, ILedgerResponse};
