// Plain barrel import, unlike the old @activeledger/sdk-based version of
// this file - that one needed deep imports to dodge a top-level crash in
// Metro (React Native's bundler) caused by the SDK's `events.js`. This
// file only ever runs in real Node.js (minigate, scanner-web's server-side
// API routes) - wallet-mobile now uses web-transport.ts's WebTransport
// instead (see that file's own doc comment for why), so nothing here needs
// to be Metro-safe any more.
import {Connection, KeyHandler, TransactionHandler, KeyType} from '@activeledger/sdk-node';
import type {IBaseTransaction, IKey, ILedgerResponse} from '@activeledger/sdk-node';
import {onboardKeyTx, onboardedIdentity, stampBeforeFirstSignature} from './expiry.js';

export interface NodeTarget {
  protocol: string;
  host: string;
  port: number | string;
}

/**
 * Direct-to-node transport - thin wrapper around @activeledger/sdk-node's
 * Connection/KeyHandler/TransactionHandler. Covers generic ledger
 * operations (key generation, onboarding, signing, sending) that don't
 * need any minigate-specific business logic.
 */
export class NodeTransport {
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
   * externally-derived secp256k1 key (e.g. a mobile wallet's own BIP32/BIP44
   * derivation) - those never go through this method.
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

export {KeyType};
export type {IBaseTransaction, IKey, ILedgerResponse};
