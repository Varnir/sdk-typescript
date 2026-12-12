/**
 * Wallet-selection checks for chooseWalletForSend.
 *
 * Plain assertions run by tsx rather than a test framework - the same shape
 * Varnir's Shamir secret-sharing suite uses, and this package has no test
 * runner to hang a jest config off. Exits non-zero on the first failure so
 * `pnpm test` fails the task.
 *
 * These are the branches that decide whose money moves and from which
 * address, so each one is stated as a behaviour rather than a case number.
 */
import {chooseWalletForSend, type VarnirWalletL1Balance} from '../src/varnir-client';

const wallet = (id: string) => ({
  id,
  address: `addr-${id}`,
  chain: 'niles' as const,
  symbol: 'TRX',
  keyMethod: 'standard' as const,
});
const holding = (id: string, raw: string | null): VarnirWalletL1Balance => ({
  wallet: wallet(id),
  raw,
  amount: null,
});

let failed = 0;
function expectChoice(
  behaviour: string,
  balances: VarnirWalletL1Balance[],
  requested: string,
  needed: bigint,
  expected: string | null,
) {
  const actual = chooseWalletForSend(balances, requested, needed)?.wallet.id ?? null;
  const ok = actual === expected;
  if (!ok) failed += 1;
  console.log(`${ok ? '✔️  PASS' : '❌ FAIL'}  ${behaviour}${ok ? '' : `  (chose ${actual}, expected ${expected})`}`);
}

const NEEDED = BigInt(100);

expectChoice('uses the named wallet when it covers the send', [holding('a', '500'), holding('c', '900')], 'a', NEEDED, 'a');
expectChoice('treats holding exactly the needed amount as covering it', [holding('a', '100')], 'a', NEEDED, 'a');
expectChoice('substitutes when the named wallet is one short', [holding('a', '99'), holding('c', '900')], 'a', NEEDED, 'c');
expectChoice(
  'substitutes the best-funded wallet, not the first that fits',
  [holding('a', '0'), holding('c', '150'), holding('d', '800'), holding('e', '120')],
  'a',
  NEEDED,
  'd',
);
expectChoice('gives up when no wallet covers it, leaving the caller to explain why', [holding('a', '10'), holding('c', '20')], 'a', NEEDED, null);
expectChoice(
  'keeps an unreadable named wallet rather than moving funds to another address',
  [holding('a', null), holding('c', '900')],
  'a',
  NEEDED,
  'a',
);
expectChoice('never substitutes in a wallet whose balance could not be read', [holding('a', '1'), holding('c', null)], 'a', NEEDED, null);
expectChoice('gives up when the named wallet is absent from the reading', [holding('c', '900')], 'a', NEEDED, null);
expectChoice(
  'compares exactly above Number.MAX_SAFE_INTEGER',
  [holding('a', '9007199254740993'), holding('c', '9007199254740995')],
  'a',
  BigInt('9007199254740994'),
  'c',
);

if (failed > 0) {
  console.error(`\n${failed} wallet-selection check(s) failed`);
  process.exit(1);
}
console.log('\nAll wallet-selection checks passed');
