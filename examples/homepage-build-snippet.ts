/**
 * The exact five-step flow the marketing site shows under "Build on it" (/build).
 *
 * It lives here so it is COMPILED. A code sample on a homepage rots silently:
 * nothing fails when a method is renamed, and the first person to notice is
 * someone typing it in. `pnpm typecheck` runs `tsc` over this directory, so a
 * rename breaks the build instead.
 *
 * Keep this and the website's /build page (the
 * homepage's "Build on it" section links there since 2026-11-13) in step. The TypeScript
 * tab there is this file with the imports and the wrapper removed - the
 * homepage showed a stale hand-written variant for a while, built from
 * primitives this SDK had already absorbed into `VarnirClient`.
 */
import {VarnirClient} from '@varnir/chain-client';
import {generateRecoveryPhrase, derivePrivateKeyFromPhrase} from '@varnir/chain-client/keys';

export async function buildFlow(): Promise<void> {
  // 1. A key you generate, and keep. It never leaves this process.
  const phrase = generateRecoveryPhrase();
  const {privateKeyHex} = derivePrivateKeyFromPhrase(phrase);

  // 2. Onboard it. Signed here, posted straight to a chain node.
  const client = await VarnirClient.onboard({privateKeyHex});

  // 3. Claim a wallet, then prove ownership on-chain.
  const wallet = await client.getWallet('niles');

  // 4. Attach a scoped key — a real authority on your ledger identity.
  const scoped = VarnirClient.generateKey();
  await client.addKey({
    publicKeyHex: scoped.publicKeyHex,
    role: 'offledger',
    scopes: ['invoices:create'],
  });

  // 5. Raise an invoice on the ledger — signed by your own key, paid to your wallet.
  const invoice = await client.createInvoice({
    walletId: wallet.id,
    amount: '10',
    currency: 'native',
    name: 'Order 4021',
  });

  console.log(invoice.url);
}
