<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/readme-header-dark.png">
  <img alt="Varnir" src="assets/readme-header-light.png">
</picture>

# @varnir/chain-client

The Varnir SDK: onboard an identity, get a wallet, read balances, send
funds, and raise invoices against a Varnir ledger network, plus the
low-level signing and transport primitives it's built from.

This is what [docs.varnir.site's SDK reference](https://docs.varnir.site)
documents, and the same client Varnir's own wallet and scanner applications are built on — not a thin wrapper kept separate from the
"real" implementation.

## Why it exists

A business that builds Varnir payments and settlement into its own product does
it through an SDK: send across chains (settling on the ledger when the
recipient is on Varnir, over the chain when not), raise invoices, and verify
webhook deliveries, with every transaction signed by a key that stays in the
caller's own process. That integration is how customers on the paid plans
(Hobbyist, Trader) use Varnir, and what it moves is metered in plan credits
([credits](https://docs.varnir.site/commercial/credits)).

This package is the **reference** of the nine SDKs. The Python, Kotlin/Java,
.NET, Go, PHP, Rust, Dart and Swift ports are pinned to golden vectors generated from it,
so a behaviour change starts here. Varnir's own apps (the scanner and its web
wallet, the browser extension, the mobile wallet, the playground, the agent
server) are built on it too.

## How keys are held

Every transaction this SDK sends is signed with a private key that stays
in the calling process. `VarnirClient` takes your `privateKeyHex` (or an
already-onboarded identity's key) as a constructor argument and signs
locally, using either `@activeledger/sdk-node` (real Node.js) or pure-JS
`@noble/curves` (browsers, React Native) depending on which transport you
import — see [Four entry points](#four-entry-points-one-package) below.
The key is never sent to a Varnir-hosted server, and no method on this
client transmits it anywhere; the ledger only ever receives an already-signed
transaction. This is self-signing, not a hosted signing service: whoever holds
the private key controls the funds, and this SDK is how that holder signs
without handing the key to anyone else.

An already-onboarded caller supplies both halves — the private key and the
identity it's paired with. The SDK does not re-derive the identity from the
key for you (it could — `computeIdentity` does exactly that), because
treating a locally computed id as authoritative is how a caller ends up
holding an identity that exists nowhere on the ledger.

## Install

```bash
npm install @varnir/chain-client
```

Node 20.19.4 or later (`engines`). Ships compiled ESM (`dist/`) with type
declarations.

## Quick start

```ts
import {VarnirClient} from '@varnir/chain-client';
import {generateRecoveryPhrase, derivePrivateKeyFromPhrase} from '@varnir/chain-client/keys';

const {privateKeyHex} = derivePrivateKeyFromPhrase(generateRecoveryPhrase());

const client = await VarnirClient.onboard({network: 'testnet', privateKeyHex});
const wallet = await client.getWallet('niles');
console.log(wallet.address);
```

`'testnet'` is the entire network configuration — node URLs, gateway URLs,
deployed contract stream ids, each chain's ledger-side network spelling,
and native decimals are all resolved internally. A caller never needs to
know a hostname or a hex contract id.

### Payout speed

An L1 withdrawal can say how quickly it should go out: `speed` is one of
`PAYOUT_SPEEDS`, `'economy'` (within 24 hours, the default), `'standard'`
(within an hour) or `'instant'` (straight away, on its own).

```ts
const sent = await client.send({chain: 'niles', to: 'TSC9KBw...', amount: '1.5', speed: 'instant'});
sent.speed;          // 'instant' ('economy' when omitted); unset on a ledger settlement or a held proposal
sent.speedRecorded;  // true/false when you passed speed; undefined when you did not
```

Payout speeds are not built on the network yet: every withdrawal still goes
out immediately and is charged at the Standard rate, and the choice is only
recorded (a separate, best-effort `POST /api/withdrawals/speed` after the
withdrawal is accepted). The speed is never signed into the transaction, so
it changes neither the umid nor the repeat-payment fingerprint. An unknown
value throws `VarnirError('VALIDATION')` before anything is sent.
`speedRecorded === false` does not mean the send failed.

### Committed but not confirmed: `OUTCOME_UNKNOWN`

`send` can throw after the transaction already committed: if the stream it
created can't be read back in time (read-after-write lag, more likely under
Activeledger v5's P2P commit), the SDK doesn't know whether it moved money or
is held for co-sign. **Never resend** on this error — confirm first:

```ts
import {VarnirError} from '@varnir/chain-client';

try {
  await client.send({chain: 'niles', to: 'TSC9KBw...', amount: '1.5', ref: 'invoice-42'});
} catch (err) {
  if (err instanceof VarnirError && err.code === 'OUTCOME_UNKNOWN') {
    console.error('commit unknown:', err.committedUmid);
    // err.message names the created stream to check with getTransferProposal,
    // or look err.committedUmid up in the transaction history.
  } else {
    throw err;
  }
}
```

See [the error taxonomy](https://docs.varnir.site/sdk/core-contract#6-error-taxonomy).

### When to call again: `retryable`

`retryable` on an error means the same call may be made again without checking
anything. It is true on `NODE_UNREACHABLE` from a read, or before anything was
sent. It is false when a write was submitted and nobody answered: a node may
have committed it, and calling again signs a new transaction, which can pay
twice. Check your balance or the ledger first. Three writes stay `true`,
because repeating them is safe: `onboard`, `leaveTenant`, and
`createInvoice` with a retry token (`fixedExpireAt`). An error raised after the
call claimed a wallet is never retryable and names it in `walletId`: use that
wallet, do not claim another.

### Verifying webhooks

A webhook receiver needs only the signing secret
(`(await client.getWebhookSettings()).secret`), not a client or a key:

```ts
import {verifyWebhookRequest} from '@varnir/chain-client';

// rawBody: the request body EXACTLY as received (a string here; a Uint8Array also works), before JSON.parse.
// headers: a Fetch Headers, or Node's req.headers.
if (!verifyWebhookRequest(secret, rawBody, req.headers)) {
  res.statusCode = 401;   // not from Varnir, or stale: do not process it
  return res.end();
}
const event = JSON.parse(rawBody);
```

Deliveries carry `X-Varnir-Timestamp` (unix seconds) and
`X-Varnir-Signature: v1=<hex HMAC-SHA256 of "{timestamp}." + body>`.
`verifyWebhookSignature({secret, body, timestamp, signature})` takes the two
header values directly. Both return `false`, never throw, on a missing or
malformed header, a timestamp more than `WEBHOOK_TOLERANCE_SECONDS` (300)
either side of your clock, or a mismatch; the comparison is constant-time.

### First payments to a new recipient (off by default)

New-recipient protection is built into `Varnir.CryptoTransfer` but switched
off by default on the network (a contract kill switch; see
[the new-recipient hold](https://docs.varnir.site/sdk/backends#payout-speed-and-the-new-recipient-hold)).
It is also off for each identity until its owner turns it on with
`await client.setWithdrawalHold(true)` (instant, any fund key). When it is on,
the first payment an identity makes to an address or identity it has never
paid is held for 24 hours: `send()` still succeeds, but the result carries `hold` and nothing
has reached the recipient. The owner is told in the wallet's Inbox and by any
alerts they have set up. Only while Varnir's email is switched on (it is off by
default) are they also emailed a cancel link and a speed-up code.

```ts
const sent = await client.send({chain: 'niles', to, amount: '5'});
if (sent.hold) {
  console.log(`held until ${sent.hold.until}`);         // waitForTransfer throws WITHDRAWAL_HELD
  // await client.speedUpTransfer(sent.hold.id, code); // owner key + the speed-up code (emailed only while email is on)
  // await client.cancelHeldTransfer(sent.hold.id);    // money back to your balance
}
```

A payout bot never needs to do anything: protection stays off unless turned
on. Once on, `await client.setWithdrawalHold(false)` turns it off - owner key
only, and it takes effect 24 hours later (`effectiveAt`). `learnKnownAddresses(signStreamIds)`
teaches it the recipients you have already paid.

On a network whose contracts have the trading switch, turning protection on also turns trading off: swaps, order fills and market matches are refused with `TRADING_OFF`, for
either side. `await client.setTrading(true)` (owner key) turns it on 24 hours later, whether protection is on or off, and
`getTrading()` says where it stands. Turning protection off does not turn trading back on. TypeScript only for now.

Every port has these hold methods (named in its language's style) and reads a
hold off a send result; `results.json` pins what they return.

If a held payment pays an invoice (paying an invoice from a Varnir balance is
not live yet), the invoice's amount stays reserved on its wallet while the
payment is held. `cancelHeldTransfer` then also names that wallet (`$o.wallet`,
read off the hold), as the ledger requires, and every port does the same.
`openInvoicesOf` and `nextFreeInvoiceAmount` count a reserved amount as taken,
even past its expiry, as the ledger does (the ports' copies of these two do not
yet). Not yet proven live.

### Check a wallet before you pay it

`checkWallet` reads a TRON address's recent history from your own host,
pays for the check with a credit hold signed by your key, and returns the
backend's report and Safety Score. `maxPrice` refuses before anything is
paid, and `ref` makes a retry safe: the same ref is never charged twice.

```ts
const check = await client.checkWallet({address: 'T…', depth: 'basic', maxPrice: 150});
console.log(check.score, check.band, check.disclaimer); // always show the disclaimer with the score
```

The Safety Score is an automated indicator from public chain data, not a
rating or advice. The flow, the typed errors and the REST wire contract
for the other SDKs are documented in
[the wallet check guide](https://docs.varnir.site/sdk/wallet-check).
Every port has the wallet-check methods.

### Leave a tenancy

`leaveTenant` clears this identity's tenant membership record with exactly
one of its own live stake-100 owner keys: the tenant does not sign and is not
asked. The transaction's only input is the identity's own stream, so nothing
shared is locked. Pass `tenantId` to have the ledger check the record is that
tenant's; without it, whatever record the identity holds is cleared. The
`tenant-member-left` event names the tenant from the record's master id `m`
or from `tenantId`.

```ts
const {umid, alreadyLeft} = await client.leaveTenant({tenantId}); // tenantId optional
```

When the ledger says there is no record to clear, it resolves
`{umid: null, alreadyLeft: true}` instead of throwing: that is what a resend
after a lost reply sees (and an identity that never joined). Other refusals
throw a `LedgerRejection` (`IDENTITY_RECOVERED` for a recovered identity,
`CONTRACT_REJECTED` otherwise); bad input or a missing contract id throws
`VALIDATION` before anything is signed.

`membershipMasterOf(tm)` returns the tenant master id a membership record
names (`tm.m`, written by `join` on the testnet contract tree since
2026-11-07), or null for an older record without it.

Needs the Varnir.Tenants contract id as `endpoints.contracts.tenants`
(not yet in the named network configs); the `leave` entry is on the testnet
contract tree only. Leaving ends the membership record only: it does not
clear markets eligibility, and whether the identity can join again is up to
the tenant's gateway. Every port has `leaveTenant` (vectors `leaveTenant` in
`requests.json` and `results.json`).

### Prediction markets (`client.markets`)

`client.markets` reads a tenant's prediction markets and trades them with this
identity's own key. Reads need no key: `listMarkets(tenantId)`, `getMarket(id)`
(question, collateral, times, caps, the resolution trail, and the status
computed exactly as the contract's `finality()`), `getOrderBook`, `getDepth`
(best YES bid and ask), `getPosition`, `listPositions`, `getEligibility`,
`listMyOrders`, `getOrderStatus`. Writes: `placeOrder` (or `signOrder` then
`postOrder`), `cancelOrder`, `mintPair`, `mergePair`, `redeem`, `dispute`, a
resolver's `resolveVote`, and `joinMarkets` / `leaveMarkets` (a signed access
request to the operator's gateway). Operator actions (create, pause, delist)
need the tenant key and are not here.

```ts
const {markets} = await client.markets.listMarkets(tenantId);
const m = markets.find((x) => x.finality.state === 'open' && !x.tradeBlock);
// Buy 10 YES shares at 40 cents (one share pays one whole collateral token on YES).
const placed = await client.markets.placeOrder({marketId: m!.marketId, side: 'buy', outcome: 'yes', shares: '10', priceCents: 40});
```

Before anything is signed, the client refuses what the gateway or the
contract would refuse, in their own words (`VALIDATION`, text starting
`Markets - `); the gateway's own refusals come back verbatim. The pure rules
(`buildMarketOrder`, `marketOrderHash`, `checkMarketOrder`, `marketFinality`,
`marketTradeBlock`) are exported too.
TypeScript only so far; the shared `markets.json` vectors pin it for the ports.

### Send as a tenant member (membership signing)

A member of a tenant whose signing mode is `membership` can send a
tenant-tagged transfer without the tenant's gateway. Pass the id of the
tenant (or sub-tenant) master the identity joined:

```ts
const r = await client.transferOnLedger({to: recipientIdentity, chain: 'sep', amount: '1.5', tenant: {id: tenantMasterId}});
console.log(r.tenant?.quote); // {fee, total[, base, overlay]}: the tenant fee, on top of the amount, in the same asset
```

What it does:

1. Reads the tenant master (and a sub-tenant's parent master) and this
   identity's own stream, for its membership record `tm`, straight from the
   ledger nodes (see "The reads need no gateway" below).
2. Refuses before signing: `TENANT_NEEDS_GATEWAY` for a `live` tenant (its
   tenant key must sign every transfer, so use its gateway),
   `TENANT_NOT_MEMBER` (no record, someone else's record, or revoked). There
   is no membership lease (2026-11-30): `tm.expires` is not read, so
   `TENANT_MEMBERSHIP_EXPIRED` is no longer raised. Joining still needs the
   tenant's gateway. A read that is not found, or that the nodes do not agree on, is
   `TENANT_READ_FAILED` (retry), never "not a member".
3. Builds the transfer the way the tenant gateway's `/v1/prepare` does:
   `$i.owner.tenant = {id, version, [parentVersion,] maxFee}` with the fee
   quoted now as `maxFee`, the sender's shard as an unsigned `$o.tenant`,
   `$r.tenant` unless every shard holds a current fee-config copy, and
   `$r.parent` for a sub-tenant. For the plain shape (no `ref`, `repeat`,
   `toAddress` or `wallet`, which `/v1/prepare` never builds), a test checks
   it is byte for byte what `/v1/prepare` builds, for a tenant and for a
   partner tagged through its parent's gateway. With those extra fields the
   body differs from the gateway's (the ledger accepts both).
4. Signs it with this identity's key only, and sends it to the ledger nodes
   through the tenant's entry node (the same node the tenant gateway uses).
   That node is picked from the positions in `ledgerNodes`: overriding
   `ledgerNodes` (another order or count) picks a different node, and two
   writes to one shard through different nodes lock it for about 70 s.

A transfer sent this way skips the tenant gateway's per-IP rate limit and
its activity log. That is not a limit bypass: the gateway sets no per-asset
minimums or daily caps on transfers, and the ledger checks the tag, the
membership and the fee.

**The reads need no gateway.** All three are read from the public ledger
nodes with `POST /a/stream` and the body `{"$streams": [id, "<id>:stream", ...]}`
(only `GET /a/stream/<id>` is refused, with 403). By default they come from
ONE node: the first in `ledgerNodes` order (the order sends try them), with a
10 s timeout. The next node is asked, for the streams still unanswered, only
when a node gives no usable answer: it is down, times out, returns a non-2xx
status, sends something that is not a JSON array or is over the size caps,
reports the stream locked, or sends a document that cannot be read (no string
`_rev`, nested too deep, a number JSON cannot carry). "Not found" from a node
that answers is its answer: no other node is asked, and the transfer fails
with `TENANT_READ_FAILED`. If no node answers, that is `TENANT_READ_FAILED` too.

One node is enough because the ledger re-checks everything the transfer
depends on when it runs it: the tenant, the shard, the fee and the
membership, and it refuses a fee above the signed `maxFee`. A wrong read
costs a refusal, never funds.

Strict mode is opt-in: `nodeReadQuorum: 2` (or more) asks every node at
once and uses a document only when that many return the same state: the
same `_rev`, the same `umid` in the `:stream` meta (the last transaction
that wrote the stream) and the same content. A node with no answer is not
counted. One stale node among four is outvoted; a 2-2 split, nodes that all
disagree, or a single answer is `TENANT_READ_FAILED`, and "not found" also
needs the quorum. A `nodeReadQuorum` below 1 or not a whole number throws.
The helper is exported as `readStreamsFromNodes(nodes, ids, {quorum, timeoutMs})`.

So this path needs no gateway at all: no tenant gateway, no tenant signature
and no Varnir gateway. The old read through the Varnir gateways'
`/console/stream/<id>` is kept only as an opt-in fallback for a stream that
no node answers (strict mode: that reaches no quorum): `new VarnirClient({..., nodeReadGatewayFallback: true})`
(default `false`). The submit goes straight to the nodes. `send()` does not
take `tenant` yet, and only the TypeScript SDK has this option (the ports follow the same rules). The pure helpers (`tenantShardIndexFor`, `tenantShardStreamId`, `tenantQuoteFee`,
`tenantQuoteSplit`, `tenantMemberHash`, `buildTenantMembershipTransfer`)
are exported too, for a caller that reads the streams some other way.

### Invoices on the ledger

`createInvoice` creates the invoice ON THE LEDGER (`Varnir.Invoices` `create`): the client signs it with the
identity's own owner key and sends it to the ledger nodes, then gives the scanner its display copy (name,
description, reference, webhook URL; `registerInvoice`). One invoice is paid to one wallet in one asset:

```ts
const invoice = await client.createInvoice({
  chain: 'niles',            // reuse a wallet of this account there (or claim one); or walletId / newWallet
  currency: 'USDT',          // 'native', a registry token address, or its symbol
  amount: '25.50',
  name: 'Order 1042',
  fixedExpireAt: Date.now() + 120_000 + Math.floor(Math.random() * 1000), // the retry token, unique per order
});
// invoice.url (pay page), invoice.address (pay-to), invoice.amount / rawAmount, invoice.walletId, invoice.umid
await client.cancelInvoice(invoice.id);
```

- The pay-to address, the wallet's open invoices and the token's address and decimals come from agreed ledger
  node reads, never a gateway. The reads need 2 agreeing nodes unless the invoices contract is the testnet's
  (`allowSingleNodeInvoiceReads: true` is for a private dev/test ledger).
- The same amount open twice on a wallet is refused by default (`error.nextFreeAmount`, computed locally);
  `onAmountTaken: 'nextFree'` takes the next free amount and sets `amountAdjusted`.
- Retrying: pass `fixedExpireAt` from the start; after `NODE_UNREACHABLE` or `OUTCOME_UNKNOWN` call again with the
  same arguments and token, and the first invoice is found instead of a second one made. An identical rebuilt create
  is refused by the ledger as `Transaction Exists`: the SDK then returns the first invoice, or `ALREADY_SETTLED` with
  `error.invoiceId` once it was paid, cancelled or expired (a new order needs a new `fixedExpireAt`). A token in the past only
  looks (`OUTCOME_UNKNOWN` until 25 minutes and a minute of skew after it, then `NOT_FOUND`: no OPEN invoice under
  it, check `listInvoices`). Without a token an unknown outcome is `OUTCOME_UNKNOWN`: check `listInvoices()` before
  creating another.
- A tenancy member gets a tenancy invoice it signs itself when its tenancy allows member-signed invoices
  (`invoiceFee.memberSigned`); otherwise `VALIDATION` before signing (the tenancy does not allow member-signed
  invoices; there is no gateway path: every invoice goes straight to the ledger). The create names no tenancy: its
  shard is an unsigned `$o.tenant`, the terms shown are signed in `invoice.fees`, and the ledger finds the tenancy from
  the identity's membership record. Against an older Varnir.Invoices, which refuses that shape cleanly, the same call
  signs the tagged shape (`$i.owner.tenant`) instead. A scoped
  `offledger` key, or an `apiKey`-only client, cannot create one (`NOT_OWNER`).
- An amount below the network's deposit minimum (about US$1: 1 whole unit of a dollar stablecoin, a fixed small
  amount of a testnet's native coin) is `VALIDATION` before a wallet is listed or claimed and before anything is signed (a named wallet id and the token registry are read first): invoices are paid by one
  deposit of the exact amount, and a deposit below the minimum is never credited, so the invoice could never be paid.
  The figures are the published defaults (`depositMinimum`); a gateway's own override is not visible here. Bitcoin
  and tokens with no known value have no minimum.
- `createScannerInvoice` is the old scanner-only invoice (`wallets` / `newWallets`), for a network whose scanner has
  no ledger invoices; the testnet scanner refuses it.

The full method reference — `onboard` / `new VarnirClient({privateKeyHex, identity})`,
`identityExists`, `getIdentityStream`, `listWallets`, `getWallet`,
`createWallet`, `getBalances`, `send`, `getTransfer`, `waitForTransfer`,
`createInvoice`, `cancelInvoice`, `registerInvoice`, `createScannerInvoice`, `listTransactions`, `getDeposit`, `getReceipt`, and the
statics `generateKey` / `computeIdentity` — lives
at [docs.varnir.site](https://docs.varnir.site).

## Four entry points, one package

```ts
// The SDK, plus every low-level primitive it is built from.
import {VarnirClient, signPayloadBase64, sendToAnyNode, gatewayGet} from '@varnir/chain-client';

// Recovery phrases and BIP32/BIP44 derivation, re-exported from
// @varnir/signing. A subpath because it pulls in bip39 and its wordlist,
// which callers of the main entry point have no use for.
import {generateRecoveryPhrase, derivePrivateKeyFromPhrase} from '@varnir/chain-client/keys';

// Direct-to-node, real Node.js only — @activeledger/sdk-node, signs via
// node:crypto.
import {NodeTransport, importEllipticCurveKey} from '@varnir/chain-client/node';

// Direct-to-node, browsers and React Native — @activeledger/sdk-web,
// signs via @noble/curves (pure JS, no native/WebCrypto dependency).
import {WebTransport, importEllipticCurveKey} from '@varnir/chain-client/web';
```

Pick the transport by where your code runs, not by habit:

- **`@varnir/chain-client`** (default import) — `VarnirClient`, the
  network/chain registry, a typed gateway HTTP client, and the manual-sign
  helpers. No dependency on either ledger SDK, so it's safe to import from
  anywhere, including a React Native bundler.
- **`@varnir/chain-client/node`** — `NodeTransport`: generic direct-to-node
  ledger operations (key generation, onboarding, signing, sending) via
  `@activeledger/sdk-node`. Real Node.js only.
- **`@varnir/chain-client/web`** — `WebTransport`: the same method shape as
  `NodeTransport`, via `@activeledger/sdk-web`. Safe in browsers and React
  Native — no Node core-module dependency, so it needs no polyfills.

Each transport lives behind its own subpath (via `package.json`'s
`exports` map) so a bundler never needs to tree-shake the other ledger SDK
out — it's simply never imported unless you ask for it.

## Importing an externally-derived key

If you already derive a secp256k1 key pair yourself (your own BIP32/BIP44
path, a hardware wallet, anything that isn't this package's own key
generation), `importEllipticCurveKey` (from `/node` or `/web`) wraps an
already-derived compressed secp256k1 key pair into the shape
`NodeTransport`/`WebTransport`'s `signTransaction`/`onboardKey` expect,
without going through this package's own key generation:

```ts
import {importEllipticCurveKey, WebTransport} from '@varnir/chain-client/web';

const key = importEllipticCurveKey({privateKeyHex, publicKeyHex}); // your own key pair
const transport = new WebTransport();
await transport.onboardKey(key);
```

`publicKeyHex` must be the **compressed** form (33 bytes) — the uncompressed
form is not supported.

## Examples

`examples/wallet-and-invoice-flow.ts` is a complete external-automation
walkthrough — onboard an identity, get a testnet wallet, and raise an
invoice against it, entirely client-signed. Run it with
`npx tsx examples/wallet-and-invoice-flow.ts` from this package's directory.
Its invoice step creates the invoice on the ledger (`createInvoice`).

## Known limitations

- `createInvoice` is the ledger invoice; `createScannerInvoice` (the scanner-only row, `POST /api/invoices`) works
  only against a scanner with no invoices contract; the testnet scanner refuses it with `409`
  `INVOICE_ON_LEDGER`. Every invoice is member-signed straight to the ledger (the tenancy gateway's invoice route is
  retired): a member of a tenancy that does not allow member-signed invoices cannot raise one until the tenancy turns
  `memberSigned` on.
- A token may be named by a Tron base58 address (`T...`) on a Tron network
  (`getToken`, `send`, `transferOnLedger`, order legs, `marketOrder`): it is
  decoded to the registry's hex form; on any other network it is refused with
  `VALIDATION`. The web wallet and phone send screens still refuse it.

- `listTransactions` is served by any gateway and does **not** require the
  centralized scanner: the gateway answers from the scanner's D1 activity
  feed when it can reach it, and from its own rolling ~7-day cache
  otherwise — the scanner's feed is the durable, cross-gateway archive,
  not a hard dependency. The feed's rows are the user-facing projection
  (`kind`, `status`, `from`/`to` as identities or addresses) — deliberately
  NOT the raw ledger event stream, so key lifecycle events (key
  generation/assignment, onboarding) are not in it.
- Most reads are served by any gateway too (balances, transfers, deposits,
  the order book). Only the Varnir API methods — invoices, webhooks, and
  the wallet index — genuinely require the scanner's API origin; see
  [docs.varnir.site/sdk/backends](https://docs.varnir.site/sdk/backends).
- The React Native / native-mobile path (`WebTransport` on Hermes) has
  been verified on the web target; direct on-device iOS/Android signing
  behavior has not been separately confirmed.

## Tests

```bash
npm test
```

The suite includes the core-contract golden-vector test, send routing, payout
speed, the repeat-payment guard, the webhook verifier and the withdrawal
hold. This package is the reference: the golden vectors every other Varnir SDK
is pinned to are generated from its build.

## Related docs

- [SDK core contract](https://docs.varnir.site/sdk/core-contract): the language-agnostic spec this package is the reference for
- [Getting started](https://docs.varnir.site/sdk/getting-started), the [TypeScript guide](https://docs.varnir.site/sdk/typescript) and the rest of the
  [SDK docs](https://docs.varnir.site/sdk/backends)
- [`CHANGELOG.md`](CHANGELOG.md)

## Licence

Licensed under the MIT licence; see [`LICENSE`](LICENSE).


## Tenancy members: the shard and the optional fee cap

When this identity's own membership record names a tenancy that is live, not
stopped, signs in `membership` mode and still counts it a member (the ledger's
own rule), `transferOnLedger` and `send` name that tenancy's one valid shard for it, so the ledger
can take the tenancy's fee in the same transaction. Anyone else (no record, a
record without the tenancy id, a revoked membership, a stopped or `live`
tenancy) sends exactly as before. A tenancy you name yourself (`tenant: {id}`) works
as before.

The fee cap `maxTenantFee` is **optional and highly recommended**: pass the fee you
showed the user, in the asset's smallest unit.

- No cap: the send processes, unless the fee is above 3% of the amount or the
  tenancy raised its fee a few minutes ago (then it is refused until a cap is
  signed).
- Fee at or below the cap: the send processes.
- Fee above the cap: the send fails. A cap below the fee the SDK quotes is
  refused before anything is signed.

While the ledger's tag-free fee switch is off, a send the SDK tagged on its own
that the ledger refuses only for that reason is sent once more untagged, as
before (never after a transport failure, when the first send may have
committed), and the client then sends untagged for a few minutes without
reading the tenancy (in memory only; a change in the membership record ends
it). A tenancy whose fee config the SDK cannot use is sent untagged too: the
ledger decides.
