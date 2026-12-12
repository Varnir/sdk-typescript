/**
 * End-to-end example: an external automation onboards an identity, gets
 * itself a Tron Nile wallet, and raises an invoice against it - against the
 * live public testnet, with no Varnir-hosted server ever seeing a private
 * key.
 *
 * Run with: npx tsx examples/wallet-and-invoice-flow.ts
 * (from the package root)
 *
 * This file used to be ~190 lines: it declared node URLs and deployed
 * contract stream ids as constants, hand-built the `$i`/`$o`/`$r` shape of
 * Varnir.Onboard and Varnir.AssignOwner, generated and registered its own
 * API key pair, and polled Varnir's wallet index before it dared create an
 * invoice. All of that still happens - it is just inside `VarnirClient`
 * now, which is the point. See `src/varnir-client.ts` if you want to read
 * the transaction shapes; nothing here is a simplification of what really
 * goes over the wire.
 */
import {VarnirClient} from '@varnir/chain-client';
import {generateRecoveryPhrase, derivePrivateKeyFromPhrase} from '@varnir/chain-client/keys';

async function main() {
  const phrase = generateRecoveryPhrase();
  const {privateKeyHex} = derivePrivateKeyFromPhrase(phrase);
  console.log('Generated a new identity. Recovery phrase (save this to reuse the identity later):');
  console.log(`  ${phrase}`);

  // Submits Varnir.Onboard if this key is new, skips it if the identity
  // already exists (its id is a pure function of the public key).
  const client = await VarnirClient.onboard({network: 'testnet', privateKeyHex});
  console.log(`Onboarded: ${client.identity}`);

  // Claims a pregenerated wallet from the pool AND assigns it to this
  // identity on-chain, signed with this identity's own key.
  const wallet = await client.getWallet('niles');
  console.log(`Wallet ${wallet.id} (${wallet.address}) is now owned by this identity.`);

  // Created on the ledger (Varnir.Invoices), signed with this identity's own
  // key and paid to this wallet; the scanner keeps the display copy.
  const invoice = await client.createInvoice({
    walletId: wallet.id,
    name: 'SDK example invoice',
    amount: '10',
    currency: 'native',
  });
  console.log(`Invoice created: ${invoice.url}`);

  console.log('Balances:', await client.getBalances());
  console.log(`Fund ${wallet.address} with testnet ${wallet.symbol} and this identity can send from it.`);
}

main().catch((error) => {
  console.error('Example failed:', error);
  process.exitCode = 1;
});
