/**
 * Everything an integrator would otherwise have to be told out-of-band:
 * which hosts to talk to, which deployed contract stream ids to name in a
 * transaction, and how each chain spells itself.
 *
 * This exists so `VarnirClient` can be constructed with a single word
 * ('testnet') instead of a bag of URLs and hex ids. Previously every
 * consumer carried its own copy of these - the playground's config.ts,
 * the scanner's varnir-contracts.ts,
 * examples/wallet-and-invoice-flow.ts and the docs site all declared the same
 * four constants inline, and each one could drift from the live network
 * independently.
 *
 * `VarnirNetwork` is deliberately derived from NETWORKS' own keys rather
 * than written out as a literal union: adding a 'production' entry below
 * widens the type automatically, with no signature anywhere else changing.
 */

import {enabledNetworks, networkFacts} from '@varnir/network-codes';

export interface VarnirContractIds {
  /** Varnir.Onboard - creates an identity stream from a public key. */
  readonly onboard: string;
  /** Varnir.AssignOwner - binds a pregenerated L1 wallet to an identity. */
  readonly assignOwner: string;
  /** Varnir.CryptoTransfer - the L2 -> L1 send. */
  readonly cryptoTransfer: string;
  /**
   * Varnir.Keys - registers a key against an identity and gives it a role.
   * Needed only by `addKey`/`setApprovalThreshold`.
   *
   * Still optional, so a private or local deployment that has not deployed
   * it yet gets a clear error from `addKey` naming what to set rather than a
   * confusing contract-not-found from the ledger. The named networks carry
   * it. Varnir's local development network supplies its own id from its deploy state, which
   * differs per network.
   */
  readonly keys?: string;
  /** Varnir.TokenRegistry - maintains the registry stream below. */
  readonly tokenRegistry?: string;
  /**
   * Varnir.Swap - atomic two-leg L2 asset swap. Needed only by the swap
   * methods; optional so a deployment without it gets a clear error naming
   * what to set rather than a contract-not-found from the ledger.
   */
  readonly swap?: string;
  /**
   * Varnir.Recovery - social recovery (guardian-code migration to a new
   * key). Needed only by the recovery methods; optional so a deployment
   * without it gets a clear error naming what to set rather than a
   * contract-not-found from the ledger.
   */
  readonly recovery?: string;
  /**
   * Varnir.Plans - the credits contract. Needed only by `checkWallet`, which
   * signs a `holdService` hold on it. Optional, like the ids above: a
   * deployment without it gets WalletCheckNotEnabledError before anything is
   * sent.
   */
  readonly plans?: string;
  /** The Plans config stream (`varnir.plans.config`), the `$r.config` every Plans hold reads. Paired with `plans`. */
  readonly plansConfig?: string;
  /**
   * Varnir.Tenants - tenants and their membership records. Needed only by
   * `leaveTenant`; optional, like the ids above, so a deployment without it
   * gets a clear error naming what to set before anything is sent.
   */
  readonly tenants?: string;
  /**
   * Varnir.Markets - prediction markets (the Varnir.Markets contract reference). Needed only by `client.markets` writes and order
   * signing (an order's domain names it); optional, like the ids above, so a deployment without it gets a clear error
   * naming what to set before anything is signed.
   */
  readonly markets?: string;
  /**
   * Varnir.Invoices - invoices on the ledger (the Varnir.Invoices contract reference). Needed only by `createInvoice` and
   * `cancelInvoice`; a deployment without it gets a clear VALIDATION naming `createScannerInvoice`.
   */
  readonly invoices?: string;
}

export interface VarnirNetworkConfig {
  readonly label: string;
  /** Chain nodes a signed transaction may be POSTed to. Tried in order; the first that answers wins. */
  readonly ledgerNodes: readonly string[];
  /** Minigate gateways, for reads. Same failover treatment as the nodes. */
  readonly gateways: readonly string[];
  /** Scanner/API origin - invoices, API keys, the wallet index. */
  readonly apiBaseUrl: string;
  /** The `$namespace` every Varnir contract is deployed under. */
  readonly namespace: string;
  readonly contracts: VarnirContractIds;
  /**
   * The token registry's stream id - which L1 contracts this network credits,
   * and what each one means. Optional because a private deployment seeds its
   * own (Varnir's local network seeds it with a script).
   */
  readonly tokenRegistryStream?: string;
  readonly chains: readonly VarnirChainInput[];
}

export interface VarnirChainConfig {
  readonly label: string;
  /**
   * The spelling the ledger's own L2 book-keeping uses. An identity's
   * `layer2[network][token].balance` is keyed by this, and
   * Varnir.CryptoTransfer's votePreSign indexes that same map from
   * `$i.owner.network` - put the pool's spelling ('niles') there instead
   * and it looks up an empty partition and rejects the send as
   * "balance to low" no matter how much the identity actually holds.
   */
  readonly ledgerCode: string;
  /** The `symbol` segment of minigate's `/pregen-pool/claim/:network/:symbol` - see PREGEN_POOL_NETWORKS in the minigate's index.ts. */
  readonly poolSymbol: string;
  /** Display ticker for the chain's native asset (the network's own code is not it - Sepolia's native asset is ETH, not "SEP"). */
  readonly nativeSymbol: string;
  /** Decimal places in the native asset's smallest unit: wei (18) on EVM, sun (6) on Tron, sats (8) on Bitcoin. */
  readonly nativeDecimals: number;
  /**
   * Raw smallest-unit amount to leave spare for the wallet's own L1 gas
   * when judging whether it can cover a NATIVE send.
   *
   * A native send is not delegated - Varnir.CryptoTransfer sets
   * `delegated = false` for native and skips fee calculation entirely - so
   * the sending wallet pays its own gas out of the same balance the
   * transfer comes from. A wallet holding exactly the send amount cannot
   * actually broadcast it.
   *
   * This is a heuristic reserve, deliberately not a live gas estimate:
   * selection happens before the transaction exists, and an estimate per
   * candidate wallet would cost a round trip each. It is intentionally
   * generous - being slightly over only means passing over a wallet that
   * would have just squeaked through, while being under means picking one
   * that fails at broadcast.
   *
   * The gateway is what actually selects the signing wallet now (see
   * minigate's `selectSigningWallet`, which keeps its own copy of this same
   * heuristic rather than importing this package). This value is read by
   * this SDK only as an input to the client-side preview -
   * `getWalletL1Balances` plus `chooseWalletForSend` - for a caller that
   * wants to check "which of my wallets would cover this" before sending.
   *
   * NOT the same as Varnir.CryptoTransfer's BASEERC20 / BASETRX20, which
   * are thresholds for TOKEN transfers (far more gas: a TRC20 transfer
   * burns Energy, a plain TRX transfer mostly does not).
   */
  readonly nativeSendGasReserve: string;
}

/**
 * Every chain Varnir can hand out a wallet on. A real TS enum, not a
 * string union: `VarnirChain.Sepolia`/`VarnirChain.TronNile` are actual
 * values you can reference and autocomplete, not just a type annotation -
 * a hand-typed string literal ('nlies') doesn't fail until the request
 * comes back "Unknown chain", so this is the thing to reach for instead.
 * The raw string literals ('sep', 'niles') remain valid too (string enum
 * members ARE those exact strings at runtime) - this is additive, not a
 * breaking rename.
 */
export enum VarnirChain {
  Sepolia = 'sep',
  TronNile = 'niles',
  BnbTestnet = 'tbnb',
  /** Gate G5 (2026-09-29). A Phase C code: the ledger code is the same string. */
  BaseSepolia = 'base-sepolia',
  /** Gate G5 (2026-09-29). A Phase C code: the ledger code is the same string. */
  PolygonAmoy = 'polygon-amoy',
  /** Gates G6 and G5 (2026-09-29). A Phase C code: the ledger code is the same string. */
  ArbSepolia = 'arb-sepolia',
  /**
   * Bitcoin testnet4. Its ledger code is the same string. On
   * `VARNIR_NETWORKS.testnet.chains` while its registry entry is enabled;
   * on hold (disabled) since 2026-10-02, but still a named chain so an
   * existing balance can be withdrawn.
   */
  BitcoinTestnet4 = 'btc-testnet4',
  /**
   * Bitcoin Signet, run beside testnet4. Its ledger code is the same string.
   * Same address format as testnet4 (`tb1...`), so the chain is always named
   * with the address.
   */
  BitcoinSignet = 'btc-signet',
}

/**
 * Every place a chain is taken as *input* (a `VarnirClient` method
 * parameter, a config field) is typed as this, not the bare `VarnirChain`
 * enum - so both `VarnirChain.TronNile` and the raw literal `'niles'` are
 * always valid to pass. String enum members are exactly these string
 * values at runtime, so nothing is lost by accepting the wider type; it
 * just means existing code (docs, playground, examples) that already
 * passes `'niles'`/`'sep'` directly keeps working unchanged.
 */
export type VarnirChainInput = `${VarnirChain}`;

/**
 * The ledger's own spelling for a chain - `chainConfig(...).ledgerCode`
 * ('SEP', 'TRX-NILE', 'tBNB') - as opposed to the alias (`VarnirChainInput`,
 * 'sep'/'niles'/'tbnb') a human normally types. `chainConfig` accepts either
 * at the same input boundary, so callers building a chain input from an
 * on-ledger value (e.g. a `TransferProposal.request.network`) don't have to
 * convert it back to the alias first.
 */
export type VarnirLedgerCode = (typeof CHAINS)[VarnirChainInput]['ledgerCode'];

/**
 * One chain's config, read from the network registry (@varnir/network-codes):
 * label, ledger code, pool symbol, native symbol and decimals, and the native
 * send gas reserve. The reserves, for the record: Sepolia 0.0001 ETH (a bare
 * value transfer is 21000 gas, so this covers it to ~4.7 gwei; compare
 * BASEERC20, 0.000084 ETH, for a ~65000 gas ERC20 transfer), Nile 1.1 TRX (a
 * native transfer is free with enough bandwidth and ~0.1 TRX without; the rest
 * covers the one-off 1 TRX charge to activate a destination never seen
 * on-chain - nowhere near BASETRX20's 24 TRX of TRC20 Energy), tBNB 0.0005 BNB
 * (21000 gas at BSC testnet's usual 1-5 gwei, with headroom for a spike).
 */
function chainFromRegistry(chain: VarnirChainInput): VarnirChainConfig {
  const facts = networkFacts(chain);
  if (!facts.pool) throw new Error(`${chain} has no pregen pool in the network registry`);
  return {
    label: facts.label,
    ledgerCode: facts.ledger,
    poolSymbol: facts.pool.symbol,
    nativeSymbol: facts.nativeSymbol,
    nativeDecimals: facts.nativeDecimals,
    nativeSendGasReserve: facts.nativeGasReserve,
  };
}

const CHAINS = {
  [VarnirChain.Sepolia]: chainFromRegistry(VarnirChain.Sepolia),
  [VarnirChain.TronNile]: chainFromRegistry(VarnirChain.TronNile),
  [VarnirChain.BnbTestnet]: chainFromRegistry(VarnirChain.BnbTestnet),
  [VarnirChain.BaseSepolia]: chainFromRegistry(VarnirChain.BaseSepolia),
  [VarnirChain.PolygonAmoy]: chainFromRegistry(VarnirChain.PolygonAmoy),
  [VarnirChain.ArbSepolia]: chainFromRegistry(VarnirChain.ArbSepolia),
  [VarnirChain.BitcoinTestnet4]: chainFromRegistry(VarnirChain.BitcoinTestnet4),
  [VarnirChain.BitcoinSignet]: chainFromRegistry(VarnirChain.BitcoinSignet),
} satisfies Record<VarnirChainInput, VarnirChainConfig>;

export const VARNIR_CHAINS: Record<VarnirChainInput, VarnirChainConfig> = CHAINS;

/**
 * A contract id as a transaction should reference it: with a major-version
 * wildcard unless one is already given.
 *
 * Deploying an edited contract UPDATES it in place at the same stream id and
 * adds the new source under a new version, rather than replacing the old
 * entry. A transaction naming a bare id can then go on resolving to a stale,
 * already-loaded version indefinitely - reproduced live during a testnet
 * deploy, and the reason minigate's own Chain.getContract does exactly this.
 * `@1` matches any 1.x.x-x, so it always picks up the current source without
 * a node restart.
 *
 * The ids in NETWORKS stay bare so they remain the contract's actual address
 * for anyone reading them; the wildcard belongs on the reference, not the id.
 */
export function contractRef(id: string): string {
  return id.includes('@') ? id : `${id}@1`;
}

/**
 * Accepts a chain either by its alias ('sep') or by its ledger code ('SEP') -
 * the two spellings `toLedgerCode`/`chainFromLedgerCode` already convert
 * between - so a value read back off the ledger (which speaks ledger codes)
 * can be handed straight to this without converting it first.
 */
export function chainConfig(chain: VarnirChainInput | VarnirLedgerCode): VarnirChainConfig {
  const direct = VARNIR_CHAINS[chain as VarnirChainInput];
  if (direct) return direct;
  const viaLedgerCode = chainFromLedgerCode(chain);
  if (viaLedgerCode) return VARNIR_CHAINS[viaLedgerCode];
  throw new Error(`Unknown chain '${chain}'. Known chains: ${Object.keys(CHAINS).join(', ')}.`);
}

/**
 * Reverse of `chainConfig(...).ledgerCode` - turns 'TRX-NILE' back into 'niles' when reading balances off a stream.
 *
 * Case-insensitive on BOTH sides. Upper-casing only the input missed any
 * ledger code that isn't all capitals - 'tBNB' never matched, so tBNB
 * balances came back chainless and a tBNB proposal couldn't be confirmed.
 * Every other SDK port already compared this way.
 */
export function chainFromLedgerCode(ledgerCode: string): VarnirChainInput | null {
  const wanted = ledgerCode.trim().toUpperCase();
  for (const [chain, config] of Object.entries(VARNIR_CHAINS)) {
    if (config.ledgerCode.toUpperCase() === wanted) return chain as VarnirChainInput;
  }
  return null;
}

/**
 * The single source of truth for network-code conversion now lives in the
 * zero-dependency `@varnir/network-codes` package and is re-exported here so
 * existing consumers (scanner-web, the wallets, playground, examples) that
 * import `toCanonical`/`toLedgerCode` FROM chain-client keep working unchanged.
 *
 * It was moved out of this file because minigate and l1-relay cannot import
 * chain-client at their `node .` runtime (chain-client's `main` is a raw `.ts`
 * file and they run under CommonJS/node10 resolution) - they now require() the
 * compiled `@varnir/network-codes` directly, so both they and this package
 * share ONE table. `toCanonical` folds to the lowercase B code ('niles'),
 * `toLedgerCode` folds to the ledger/credit A code ('TRX-NILE') - opposite
 * directions; see that package for the full A/B/C convention notes.
 */
export {toCanonical, toLedgerCode} from '@varnir/network-codes';

/**
 * The network registry (per-network facts: chain id, decimals, explorer,
 * confirmations, gas, RPCs, credits), re-exported for the same consumers.
 * The phone wallet reaches it through here because Metro already resolves this
 * package.
 */
export {
  NETWORK_REGISTRY,
  networkFacts,
  tryNetworkFacts,
  evmNetworks,
  enabledNetworks,
  registryJson,
  // CoinGecko pricing, the pure parts (ids, URL, strict parse), shared by the wallets and the tenant gateway.
  coingeckoId,
  parseSimplePrice,
  simplePriceQuery,
  COINGECKO_SIMPLE_PRICE_URL,
  // The rules an RPC endpoint URL must meet (the scanner validates its stored endpoint list with them).
  rpcUrlProblem,
  // The EVM/Tron deposit minimum (the same table l1-relay and minigate apply), for invoice checks and deposit screens.
  depositMinimum,
  isBelowDepositMinimum,
  wholeToRaw,
  // Whether a deposit shows "awaiting rollup" between pending and confirmed, and the registry's wait for it.
  rollupDeposit,
} from '@varnir/network-codes';
export type {NetworkFacts, NetworkFamily, Finality, GasModel, SpeedWeights, SimplePrice, DepositMinimum} from '@varnir/network-codes';

const NETWORKS = {
  testnet: {
    label: 'Varnir testnet',
    ledgerNodes: [1, 2, 3, 4].map((n) => `https://node${n}-testnet.varnir.site`),
    gateways: [1, 2, 3, 4].map((n) => `https://gate${n}-testnet.varnir.site`),
    apiBaseUrl: 'https://scanner.varnir.site',
    namespace: 'varnir',
    contracts: {
      onboard: '79bfad7705d57b81e4e15cbce425686d97e240972e5d319058c675685bc4dc98',
      assignOwner: 'fd9e832e1169d5fb1aa7a591cdbd8bb74dff7addde4e26176bf21f6569ef8e64',
      cryptoTransfer: '088067b4445fe980865ae3c7fcf20564580abe0ca3f08bf123719c4a75611d1f',
      // Deployed 2026-09-04 as part of the BPKeys -> Keys rename. A new
      // contract NAME deploys to a new stream rather than updating in place,
      // which is how this id came to exist at all: the old one was never
      // written anywhere this repo could read.
      keys: 'b6270b7200a7deefdd568a2cb174f5658af5756b021adc67a6dd7e958e8994c1',
      tokenRegistry: '1f0778d8c2c8e58d9ebb08d6adcb59bd5bfe2f8a18e712d7ae46aabeccd075ed',
      // Deployed 2026-09-07 (a new contract name -> a fresh stream id). The
      // atomic two-leg L2 swap - see Varnir.Swap.
      swap: '0a1bfa700f4d0798442c985c6b677a2819e3c67250fda438bca377c4fb7dff29',
      // Deployed 2026-09-23 (contract set 1.0.70) and configured with the four
      // gateway origins (configure umid edc29302...). Social recovery - see
      // Varnir.Recovery.
      recovery: '23e033bbba208de4a7ce51f27a23ee299909847ff0f5f4f4eb5445c379f2ce79',
      // Varnir.Plans and its config stream, as the scanner's deploy-manual.sh
      // (NEXT_PUBLIC_PLANS_CONTRACT_ID) and Varnir.CryptoTransfer's
      // PLANS_CONFIG_STREAM name them on testnet. Wallet checks sign their
      // credit hold here.
      plans: '76f193e869e21934868647c20411a7bf168eda74da82e4635e677e479ec35420',
      plansConfig: '838429b38548b2847e0cc8e2f574c7cff0ef3af065e9289dc928851384dc08ab',
      // Varnir.Markets, as the gateways' MARKETS_CONTRACT_ID, the market bots and the markets demo name it on
      // testnet (the markets-bots runbook).
      markets: 'dc4f0a4095add3dcf505b522f291d99a0ab9c4db353cdfe404e9c20b08627514',
      // Varnir.Invoices, as the testnet scanner's INVOICES_CONTRACT_ID and the other SDKs' testnet config name it.
      invoices: '6957783681f591c5c85421bc778c483d9ffbdfb6cd4e8150adf3f61a0606a32e',
    },
    // The registry's own stream, seeded 2026-09-05 - not a contract, the
    // document the contract maintains. Readers need this id, so it lives
    // beside them; it is public state, unlike the key that may write to it.
    //
    // Re-seeded 2026-09-05 with identical contents. The first registry's
    // recovery phrase was printed to stdout by the seeding script and so ended
    // up in a terminal transcript - and that phrase is the only thing that can
    // add, disable or re-price a token on this network. The old stream is
    // abandoned rather than trusted; the script writes the phrase to a
    // mode-600 file now instead of logging it.
    tokenRegistryStream: 'cfc6d4133fbe5ea99762c7b8dd9925074b158bf3ad24dc88cd2c5113f2dc02c0',
    // The registry's enabled testnet entries with a pregen pool.
    chains: enabledNetworks('testnet')
      .filter((n) => n.pool)
      .map((n) => n.canonical as VarnirChainInput),
  },
} satisfies Record<string, VarnirNetworkConfig>;

/** The networks a client can be pointed at. One today; adding another here widens this type on its own. */
export type VarnirNetwork = keyof typeof NETWORKS;

export const VARNIR_NETWORKS = NETWORKS as Record<VarnirNetwork, VarnirNetworkConfig>;

/**
 * Point a client at a deployment that isn't one of the named networks -
 * Varnir's local development network, or a private testnet. Anything left out falls back to
 * the named network's own value, so overriding just `ledgerNodes` is a
 * valid thing to do.
 */
export interface EndpointOverrides {
  ledgerNodes?: readonly string[];
  gateways?: readonly string[];
  apiBaseUrl?: string;
  namespace?: string;
  contracts?: Partial<VarnirContractIds>;
  tokenRegistryStream?: string;
}

export function resolveNetwork(
  network: VarnirNetwork,
  overrides?: EndpointOverrides,
): VarnirNetworkConfig {
  const base = VARNIR_NETWORKS[network];
  if (!base) {
    throw new Error(`Unknown network '${network}'. Known networks: ${Object.keys(NETWORKS).join(', ')}.`);
  }
  if (!overrides) return base;
  return {
    ...base,
    ...overrides,
    contracts: {...base.contracts, ...overrides.contracts},
  };
}

/**
 * A human decimal amount ('0.01') into the raw on-chain integer the ledger
 * stores and Varnir.CryptoTransfer reads ('10000000000000000').
 *
 * String arithmetic rather than `Number(x) * 10 ** decimals` on purpose: a
 * double can't hold 18 significant digits, so the float route silently
 * corrupts the low-order wei of any non-trivial ETH amount (1.1 ETH lands
 * as 1100000000000000128). Padding the fraction as text is exact at any
 * width. Ported from the scanner's deposit-format.ts's
 * parseNativeAmount, which the /wallet page's own send flow already uses.
 *
 * Throws rather than rounding for an amount carrying more fraction digits
 * than the unit can represent: 0.0000000000000000001 ETH is not zero, it's
 * a typo, and quietly rounding a send amount down is the wrong answer.
 */
export function toRawAmount(amount: string | number, decimals: number): string {
  const trimmed = String(amount).trim();
  if (!/^\d*(\.\d*)?$/.test(trimmed) || trimmed === '' || trimmed === '.') {
    throw new Error(`'${trimmed}' is not a plain non-negative decimal amount.`);
  }
  const [whole, fraction = ''] = trimmed.split('.');
  if (fraction.length > decimals) {
    throw new Error(`Amount '${trimmed}' has more than ${decimals} decimal places, which this asset can't represent.`);
  }
  const raw = `${whole || '0'}${fraction.padEnd(decimals, '0')}`.replace(/^0+(?=\d)/, '');
  if (raw === '0') throw new Error(`Amount '${trimmed}' rounds to zero.`);
  return raw;
}

/** The inverse of toRawAmount - a raw on-chain integer as a human decimal string. */
export function fromRawAmount(raw: string, decimals: number): string {
  if (!/^\d+$/.test(raw)) return raw;
  const padded = raw.padStart(decimals + 1, '0');
  const whole = padded.slice(0, padded.length - decimals) || '0';
  const fraction = padded.slice(padded.length - decimals).replace(/0+$/, '');
  return fraction ? `${whole}.${fraction}` : whole;
}
