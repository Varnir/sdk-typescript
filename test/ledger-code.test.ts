/**
 * Ledger code -> chain, for every configured chain.
 *
 * Driven off VARNIR_CHAINS rather than a hand-written list, because the bug
 * this guards against was one chain's spelling: 'tBNB' is the only ledger
 * code that isn't all capitals, and chainFromLedgerCode upper-cased its input
 * but not the configured code, so tBNB never matched. A new mixed-case chain
 * is covered here the moment it's configured.
 */
import {VARNIR_CHAINS, chainConfig, chainFromLedgerCode, type VarnirChainInput} from '../src/networks';

let failed = 0;
function check(behaviour: string, ok: boolean, detail?: string) {
  if (ok) {
    console.log(`✔️  PASS  ${behaviour}`);
  } else {
    failed++;
    console.error(`❌ FAIL  ${behaviour}${detail ? ` - ${detail}` : ''}`);
  }
}

for (const [chain, config] of Object.entries(VARNIR_CHAINS) as [VarnirChainInput, {ledgerCode: string}][]) {
  const code = config.ledgerCode;
  for (const spelling of [code, code.toUpperCase(), code.toLowerCase(), ` ${code} `]) {
    const got = chainFromLedgerCode(spelling);
    check(`chainFromLedgerCode(${JSON.stringify(spelling)}) is '${chain}'`, got === chain, `got ${String(got)}`);
  }
  let viaConfig: string | null = null;
  try {
    viaConfig = chainConfig(code as VarnirChainInput).ledgerCode;
  } catch (error) {
    viaConfig = `threw: ${(error as Error).message}`;
  }
  check(`chainConfig('${code}') resolves by ledger code`, viaConfig === code, `got ${viaConfig}`);
}

check("an unknown code is null, not a guess", chainFromLedgerCode('NOPE') === null);

if (failed > 0) {
  console.error(`\n${failed} ledger-code check(s) failed`);
  process.exit(1);
}
console.log('\nAll ledger-code checks passed');
