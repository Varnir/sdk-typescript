import {MinigateTarget, MinigateTransport} from './minigate-transport.js';

export interface ChainClientOptions {
  minigate: MinigateTarget;
}

/**
 * The public surface for minigate-backed lookups (deposit flows, fee-aware
 * sends, wallet/receipt/transaction reads - see MinigateTransport). A
 * direct-to-node connection is a separate concern with two different
 * platform-specific implementations - see node-transport.ts's
 * NodeTransport (real Node.js: minigate, scanner-web's server-side API
 * routes) and web-transport.ts's WebTransport (browsers and React Native)
 * - imported from this package's `/node` and `/web` subpaths respectively,
 * never from here. Keeping them out of this file and out of index.ts is
 * what makes each one's own SDK dependency (@activeledger/sdk-node vs.
 * @activeledger/sdk-web) actually excluded from a consumer's bundle that
 * only imports the other, regardless of the bundler's own tree-shaking -
 * previously (single `@activeledger/sdk`, statically imported here
 * unconditionally) that guarantee depended entirely on the bundler, which
 * is exactly what forced the phone wallet's old polyfill stack into
 * existence for code it never even used NodeTransport's Node-only half of.
 */
export class ChainClient {
  readonly minigate: MinigateTransport;

  constructor(options: ChainClientOptions) {
    this.minigate = new MinigateTransport(options.minigate);
  }
}
