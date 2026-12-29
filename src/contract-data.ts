/**
 * `$tx.$data`: the declaration a transaction needs when its entry rewrites the contract's own data
 * (`setContractData`, stored on the `<contract id>:data` stream).
 *
 * From Activeledger 5.13.0, once the network build is 51300, a node refuses (code 1241) an entry that calls
 * `setContractData` with CHANGED content unless the signed transaction says so: `$data: true` at the top of `$tx` (next
 * to `$namespace`, `$contract`, `$entry`; inside the signature and the umid), or `<id>:data` named in `$o`. Below build
 * 51300 nodes ignore `$data`, so carrying it now is safe on every build. It is per transaction, and only for these
 * entries: a transfer, send, withdrawal or deposit credit reads the contract data and never carries it.
 *
 * CONTRACT_DATA_WRITERS is every entry of the testnet contracts that can reach a `setContractData` call.
 * The contracts' own test suite (contract-data-writers.test.ts) scans the contracts and fails when a new call site
 * appears that is not accounted for here, and checks the copies that cannot import this package (the gateway's and the
 * deployer's) agree with it.
 */
export const CONTRACT_DATA_WRITERS = {
  'Varnir.Broadcast': ['mod'],
  'Varnir.ConfirmWithdraw': ['mod'],
  'Varnir.Consolidation': ['registergas'],
  'Varnir.Create': ['mod'],
  'Varnir.CryptoTransfer': ['mod', 'mpchalt', 'gasreading'],
  'Varnir.Deposit': ['mod'],
  'Varnir.Invoices': ['mod'],
  'Varnir.KeyHealthFix': ['mpcrefreshgate'],
  'Varnir.Plans': ['createConfig'],
  'Varnir.Recovery': ['configure'],
  'Varnir.TokenRegistry': ['mod'],
} as const satisfies Record<string, readonly string[]>;

export type ContractDataWriter = keyof typeof CONTRACT_DATA_WRITERS;

/** The declaration itself, to spread into a `$tx` whose entry is always a writer (an owner `mod` body, say). */
export const CONTRACT_DATA_FLAG = {$data: true} as const;

/** Whether `entry` on `contract` can write the contract's data, so its transaction must carry `$data: true`. */
export function writesContractData(contract: ContractDataWriter, entry: string): boolean {
  return (CONTRACT_DATA_WRITERS[contract] as readonly string[]).includes(entry);
}

/**
 * Sets `$data: true` on a `$tx` body BEFORE it is signed, when its `$entry` on `contract` writes the contract's data
 * (see above); any other entry is left without it. Returns the same body, as stampExpiry does.
 */
export function declareContractData<T extends object>(contract: ContractDataWriter, txBody: T): T {
  const body = txBody as {$entry?: unknown; $data?: boolean};
  if (typeof body.$entry === 'string' && writesContractData(contract, body.$entry)) Object.assign(body, CONTRACT_DATA_FLAG);
  return txBody;
}
