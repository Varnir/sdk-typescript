# Changelog

All notable changes to `@varnir/chain-client`.

## Unreleased

### Fixed: `getOrderStatus` no longer waits on a gateway that hangs (2027-01-01)

The gateways are still asked in turn, but when one has not answered after a second the next is asked as well, and each has 6
seconds instead of 10. One hanging gateway used to hold the whole read for 10 seconds.

### Added: "This account can trade" (2027-01-01)

- `getTrading(identity?)`: whether an account can trade right now, and the time of a pending turn-on.
- `setTrading(enabled)`: the owner key only. Off applies at once; on takes effect 24 hours later and can be stopped until
  then with `setTrading(false)`.
- `setWithdrawalHold(true)` now also turns trading off, and turning protection off does not turn trading back on. **A bot that
  trades and has ever had protection on needs `setTrading(true)` and 24 hours.**
- `listNotifications` lists a pending turn-on (`trading.turning_on`).
- New codes: `TRADING_OFF`, `TRADING_OWNER_KEY_REQUIRED`, `TRADING_NOT_PENDING`, `PROTECTED_FEE_TOO_HIGH` and
  `PROTECTED_FEE_LIMIT`. They were `CONTRACT_REJECTED`.

The network answers these only once the contracts with the trading switch are deployed.

### Fixed: `addKey` refuses the identity's own owner key (2026-12-30)

Adding a key that is already attached replaces it on the ledger, so adding the owner's own key, in any role, would have
left the identity with no owner and nothing able to re-key it. It is now a `VALIDATION` error for every role, not only
when `expire` is set, and nothing is sent.

### Fixed: a write that nobody answered no longer says it is safe to call again (2026-12-29)

`NODE_UNREACHABLE` had `retryable` true for reads and writes alike. After a write, a node may have committed it and lost the reply,
and calling again signs a new transaction, so an app that trusted the flag could pay twice. The code is the same, but
`retryable` is now false when a transaction, an order or a scanner invoice was sent and nobody answered. **If you retry on
`retryable`, check your balance or the ledger before you send a write again.**

- Still true: reads, failures before anything was sent, `onboard`, `leaveTenant`, and `createInvoice` with a retry token
  (`fixedExpireAt`), `markets.joinMarkets` and `markets.leaveMarkets`. Repeating those is safe.
- An error raised after the call claimed a wallet is never retryable, and `walletId` names the wallet. Use it: the same call
  again claims another. This now covers `createScannerInvoice` with new wallets and `createWallet`.
- `createWallet` and `createScannerInvoice` threw a plain `Error` when the new wallet did not reach the wallet index in time.
  It is a `VarnirError` with code `NODE_UNREACHABLE` now.
- `createScannerInvoice`: when the scanner does not answer, the error is `NODE_UNREACHABLE`. It was `fetch`'s own error.
- `postOrder`: when none accepts and any gateway does not answer, the error is a `VarnirError` with code `NODE_UNREACHABLE`,
  `retryable` false, because that gateway may have booked the order. It was a plain `Error`, or another
  gateway's `PLAN_LIMIT` or `TREASURY_GATED`. When every gateway refuses, the error is as before. `markets.postOrder` follows
  the same rule; it answered `CONTRACT_REJECTED` or `PLAN_LIMIT` when only some gateways had refused.
  - The message says that the order may be resting and to check your open orders first. The refusal of another gateway, `PLAN_LIMIT` or `TREASURY_GATED`, is its `cause`.
  - Only an answer with status `ok` counts as booked. A proxy's page, or any other answer, is no answer. It counted as an accepted order.
- `placeOrder`: when one gateway asks for approval and another does not answer, the same signed order is raised for approval, as when all of
  them ask. If the proposal is refused, you get the `postOrder` error, because the order may still be resting.

### Fixed: `marketOrder` could fill a second order after a lost reply (2026-12-29)

If a node took the fill and its reply was lost, the next node can refuse the same fill as already filled. `marketOrder`
read that as someone else's fill and filled the next order too, so the buyer could pay twice. It now stops with that
`LedgerRejection`, `afterTransportFailure: true`. **Check your balance or the ledger before you try again.** A clean "already
filled" still moves on to the next order.

`fillOrder`: when the ledger accepts the fill but returns no transaction id, the error is now a `VarnirError` with code
`OUTCOME_UNKNOWN`. It was a plain `Error` with the same message.

### Fixed: answers that do not say a transaction failed are now an unknown outcome (2026-12-28)

`sendToAnyNode`, and every `VarnirClient` method that sends through it, throws a `LedgerRejection` with
`afterTransportFailure: true` for:

- `Transaction Expired`: from Activeledger 5.21.0 a node checks `$expire` before every attempt, so the answer can follow
  an attempt that committed. It was a plain rejection.
- `Transaction Exists` and `Could not check whether <umid> was already accepted`: the same bytes were accepted before, or
  the node could not tell. They were plain rejections, except `Transaction Exists` on a resend after a lock refusal.
  `cancelInvoice` and `payInvoice` now read the invoice after either.
- `Result not confirmed, check <umid> before sending this transaction again`, which the Activeledger release after 5.21.0
  adds as the last error. Every error is read now, not only the first.
- No commits and no errors, or a reply with no `$summary` (an HTTP 500 `{error}`). Both were returned as if the
  transaction had been sent. A test stub that answers `{$umid}` alone needs a `$summary` with a `commit`.

`LedgerRejection` has two new fields: `umid`, the transaction to look up when the answer names one, and `errors`, every error
the node gave. When an answer is undecided, `message` is the undecided error, not the first one, and `code` follows it.

Check the ledger before sending again.

### Changed: `@activeledger/sdk-node` and `@activeledger/sdk-web` `^2.8.0` (2026-12-26)

Up from `^2.6.0`. Signatures, keys and phrase recovery are unchanged. What a caller can notice, in `NodeTransport` and
`WebTransport` only (`VarnirClient` sends with its own transport):

- A node that has not answered in 30 seconds is an error. The transaction may still have committed: treat it as an
  unknown outcome, not a failure.
- A 2xx answer with no `$summary` (a proxy page, `{}`) is an error instead of being returned, and a reply over 32 MB is
  refused (in Node; browsers and React Native do not apply the limit).

A secp256k1 key string with whitespace around it (a key file that ends in a newline) signs and verifies: the new
`sdk-web` refuses any character that is not hex, so the key is trimmed first.

### Added: `CONTRACT_DATA_WRITERS`, `CONTRACT_DATA_FLAG`, `writesContractData`, `declareContractData` (2026-12-20)

Activeledger 5.13.0 at build 51300 refuses (1241) an entry that changes its contract's data unless the signed `$tx`
carries `$data: true`. These name the Varnir entries that do (owner and admin entries such as `mod`, and the gateway's
`mpchalt` and `gasreading`) and set the field before signing. No SDK method sends one of them, so nothing the SDK
sends changes: transfers, sends and withdrawals never carry `$data`.

### Changed: `"sideEffects": false`, and the key-string helpers no longer load the signers (2026-12-15)

No API change. The package is marked side-effect free, and the helpers that need no cryptography moved into their own
modules: `keyTypeOf`, `onWirePublicKey`, `samePublicKey`, `POST_QUANTUM_KEY_TYPES`, `DEFAULT_KEY_TYPE` and the
`VarnirKeyType` type (`key-type.ts`); `SIGNED_MESSAGE_PREFIX`, `MAX_SIGNED_MESSAGE_BYTES`, `signedMessageText` and
`signedMessageProblem` (`signed-message-text.ts`); `PAYOUT_SPEEDS`, `BITCOIN_DEFAULT_PAYOUT_SPEED` and the `PayoutSpeed`
type (`payout-speeds.ts`). A bundler can then leave Falcon, ML-DSA and secp256k1 out of code that only uses those, as the
scanner does for the wallet code on every page. The old modules re-export everything, so every import still works.

### Added: `listNotifications` / `watchNotifications`, the owner's "needs you" list (2026-12-07)

Phase 1 of the notification area. `listNotifications({kinds?, includeInfo?})` derives, from state
already on the ledger and the scanner's public holds route, what needs this identity's owner: an open recovery against
it (`recovery.started`, `recovery.ready`), a staged guardian change or turn-off and one that recently took effect
(`recovery.config_changed`), treasury proposals waiting for approval (`approval.needed`), payments held by new-recipient
protection (`withdrawal.held`), a pending turn-off of that protection read from the identity's `withdrawHold`
(`withdrawal.protection_off`, an action item until `disableAt`) and a paid plan near renewal or just lapsed
(`plan.reminder`). Nothing is stored. It
returns `{items, cursor: null, incomplete}`: `incomplete` names each source that could not be read (`identity`,
`approvals`, `recovery`, `holds`), so a failed read is never an empty all-clear: a proposal the identity still lists that
reads as nothing is kept and reported, and only the gateway's `{notFound: true}` means the identity has no stream.
Needs no signing key.
`watchNotifications(onItem, {intervalMs?, onError?, onIncomplete?})` polls it and reports each item id once. The pure
derivation (`collectNotifications`, `recoveryNotifications`, `approvalNotification`, `holdNotifications`,
`planNotifications`, `protectionOffNotifications`) is exported for wallets that read with their own transports. Not yet in the other SDK ports
(plan phase 5).

### Removed (breaking): a guardian's withdraw is no longer offered (2026-12-07)

`withdrawRecoveryApproval(recordId)` and the `recoveryWithdrawInput` builder are removed from the public surface. Varnir.Recovery keeps its `withdraw` entry
unchanged; it is just not a feature the SDK offers. The owner's cancel stays the way to stop a recovery.

### Changed (breaking): invoice creation never sends a tenancy member to a gateway (2026-12-06)

Breaking for a caller that matched on the code: on invoice CREATION, `TENANT_NEEDS_GATEWAY` becomes `VALIDATION` (refused
before signing: a tenancy that does not allow member-signed invoices) or `CONTRACT_REJECTED` (the ledger's own refusal). A ledger
refusal that only says the identity "belongs to a tenancy" (a hub create the ledger counts as a member's) is a generic
`CONTRACT_REJECTED`: "The ledger counts this identity as a tenancy member, so it refused the invoice: try again."

Every invoice is member-signed straight to the ledger; the tenancy gateway's invoice route is retired. `createInvoice` no longer raises `TENANT_NEEDS_GATEWAY` for
invoices: a member of a tenancy that does not allow member-signed invoices (no `memberSigned`, `live` signing, or an
older membership record naming no tenancy), and `tenancyInvoice: 'refuse'` for a member, are `VALIDATION` before
anything is signed; the ledger refusing a member-signed create is `CONTRACT_REJECTED`, with the plain words "does not
allow member-signed invoices" and no gateway route. `TENANT_NEEDS_GATEWAY` stays for a `live` tenancy's transfers,
withdrawals and invoice payments.

### Changed (breaking): social recovery with guardian identities (stage 3, 2026-12-04)

Varnir.Recovery 1.0.178 on testnet accepts only
guardian identities (`identity-v1`); the emailed-code entries are gone and the old contract versions are locked, so the
old client methods could only be refused. No compatibility layer: the phone app has no users. Every request body is byte-identical to Varnir's live testnet drill; a monorepo-only test compares them and
another runs them through the contract in both trees. Requests go to the ledger nodes.
Recovery reads need 2 agreeing ledger nodes and never use the gateways, so an epoch, a config version or a
"protected" answer never rests on one node. The new option `allowSingleNodeRecoveryReads` lowers that to
`nodeReadQuorum`; use it only for a private dev or test ledger. When the nodes cannot be read or disagree,
`getRecoveryConfig` and `getRecovery` throw a retryable `NODE_UNREACHABLE`, so it is never reported as "no
recovery". `null` now means the nodes agree there is none. `getRecoveryBond` needs the same answer from more than
half of the nodes, or it throws. Bond credits, the target and payer ids, and payer != target are all checked
before signing.

- `setupRecovery` / `updateRecovery({guardians, threshold})`: `guardians` is now a list of 3 to 10 identity ids, the
  threshold 2 to the count minus 1, checked before signing; any other field (an email above all) is refused.
- New, as a guardian: `acknowledgeGuardian(owner)`, `approveRecovery(recordId)` (and `withdrawRecoveryApproval`, removed
  again 2026-12-07).
  The approval is a signed statement naming the record, the new key's hash, the target, the carried keys, an epoch
  (the guardian's withdraw count) and a 50-minute expiry, filled in from the record on the ledger.
- New, as the payer: `bondRecovery({newPublicKey, target, credits?})`, `releaseRecoveryBond()`, and
  `getRecoveryBond()` (the bond in force, from the contract data on more than half of the nodes).
- `VarnirClient.startRecovery` now needs `payer` (the identity holding the bond) and returns the `umid` too.
- `cancelRecovery` (the owner's veto, at any point while the recovery is open), `disableRecovery`,
  `finalizeRecovery`, `expireRecovery`, `getRecovery`, `getRecoveryConfig`, `recoveryIds`: same names, the new
  record and config shapes.
- New exports (`recovery.ts`): the input builders (`recoverySetupInput` ... `recoveryExpireInput`,
  `recoveryTxBody`), `recoveryCarryKeysHash`, `recoveryEpochOf`, `effectiveRecoveryConfig`,
  `acknowledgedGuardians`, `isRecoveryProtected`, `recoveryBondSplit`, the `RECOVERY_*` constants, and
  `recoveryRefusal(error)`, which turns a Varnir.Recovery refusal into a kind (`alreadyApproved`, `oldEpoch`,
  `finalAtNotReached`, `notWaiting`, `notAwaiting`, `cooldown`, ...) and a plain reason.
- Removed: `submitRecoveryCodes`, `resendRecoveryCode`, and the types `RecoveryGuardian` and `RecoveryAssignment`.
  `RecoveryRecord` drops `assignments`, `accepted`, `failedAttempts`, `overridden`, `ownerNotified` and gains
  `scheme`, `guardians`, `approvals`, `withdrawals`, `bond`; `RecoveryConfig` gains `scheme`, `guardians`,
  `setupUmid`, `acks`.

## 0.11.0 - 2026-12-04

Version 0.11.0 in `package.json` (minor: `payInvoice` behaviour once the switch is on, new `TransferProposal.invoice`
and `VarnirInvoicePayment.proposal.tenantFee`). Published to npm with `@varnir/agent-server` 0.8.0, which pins it
exactly; the GitHub tag of the TypeScript SDK for this release is `sdk-typescript-v0.11.0` (the eight ports are 0.10.0). Dependencies unchanged since 0.10.0: `@varnir/btc-core` 0.1.0,
`@varnir/network-codes` 0.2.0, `@varnir/plan-limits` 0.2.0 and `@varnir/signing` 0.3.0, pinned exactly. This is the
chain-client a policy-key or co-sign tenancy member needs to pay an invoice under M-B; 0.10.0 refuses that payment
before signing. The tag-free switch is OFF on testnet on 2026-12-04, so nothing below changes what is signed until it
is ON.

### Changed: member invoice payments from policy keys and over approval thresholds (M-B, 2026-12-04)

Not yet proven live; the tag-free switch is
OFF on testnet.

- `payInvoice` / `quotePayInvoice({publicKeyHex})`: a tenancy member's TAGGED payment from a key with a spending
  policy, or one that needs co-sign or treasury approval, is no longer refused before signing once tag-free tenancy fees
  (`tenantFeeFromIdentity`) are on (`readTagFreeFeesOn`, read fresh just before `payInvoice` signs; any failure reads
  OFF). The ledger then enforces the policy on amount plus fee, and an approval is raised with the payer's tenancy fee
  held in escrow. Switch OFF: refused exactly as before. An untagged payment of a tenancy invoice that needs approval
  is still refused. The owner key's direct payment never reads the switch.
- `VarnirInvoicePayment.proposal.tenantFee`: the fee the raise held in escrow, as `TransferProposal.tenantFee`.
- `TransferProposal.invoice` (`{id, wallet}`): what a `payinvoice` proposal pays, as the ledger stored it.
- `confirmTransfer` confirms a `payinvoice` proposal: it names `$o.to`, `$o.invoice`, `$o.wallet`, the escrow shard
  (`$o.tenant`) and, for a tenancy invoice, the creator's shard (`$o.invoiceTenant`, read from the ledger nodes at the
  confirm). It asks for no L1 wallet. A `payinvoice` proposal that records no invoice is refused before signing.

## 0.10.0 - 2026-12-03

Version 0.10.0 in `package.json` (minor: new `send()` option and new exports). The first npm release since 0.7.0:
0.8.0 was never cut and 0.9.0 was a GitHub-only release (tag `sdk-typescript-v0.9.0`), so an npm user moving from
0.7.0 gets the 0.9.0 notes below as well. Depends on `@varnir/btc-core` 0.1.0 (first npm release),
`@varnir/network-codes` 0.2.0, `@varnir/plan-limits` 0.2.0 and `@varnir/signing` 0.3.0 (unchanged), pinned exactly.

### Added: `readTagFreeFeesOn`, the tag-free fee gate (2026-12-03)

- `VarnirClient.readTagFreeFeesOn({fresh?})`: whether tag-free tenancy fees (`tenantFeeFromIdentity`) are on, read
  from Varnir.CryptoTransfer's contract data on the ledger nodes. ON only when more than half of the configured nodes
  (a node listed twice counts once) each serve it with `enabled === true`; anything else is OFF (no answer, a timeout,
  no document, a contract id that is not 64 hex, no nodes). Never throws and signs nothing. Answers are cached in
  memory for two minutes; a read no node answered is OFF and cached for 30 seconds only. `fresh: true` asks the nodes
  now (the last check before signing) and still fails closed and refreshes the cache. It is the gate a client uses
  before it shows a member's ledger-transfer fee and signs it as `maxTenantFee`.
- Exported alongside it: `readTagFreeFeesOnFromNodes`, `clearTagFreeSwitchCache`, `TAG_FREE_SWITCH_CACHE_MS`,
  `TAG_FREE_SWITCH_FAILED_CACHE_MS`, `TAG_FREE_SWITCH_TIMEOUT_MS` (5 seconds per node, asked at once).
- A member's withdrawal refused by a contract from before tag-free withdrawals ("the tenant tag must be {id, version,
  maxFee}") is now one of the switch-off refusals: a send the client tagged on its own is sent once more untagged, as
  before.

### Added: `SendOptions.maxWithdrawalTenantFee` (2026-12-03)

- A withdrawal-only tenancy fee bound for `send()`: signed as the member's `maxFee` on the L1 path (W2), exactly as
  `maxTenantFee` is there (and taking its place when both are given), and ignored on every route that settles on the
  ledger, so it never produces the tagged (capped) transfer form, which the ledger charges even before the tag-free
  switch-on. For a caller that cannot know which route `auto` takes (the agent server passes the quoted `withdrawal`
  fee). A value that is not a whole-number string is refused (`VALIDATION`) before anything is sent. `maxTenantFee`
  is unchanged. Not yet in the eight SDK ports.

### Added: tag-free tenancy fees, client side (2026-11-30)

- An on-ledger transfer with no named tenancy now reads this identity's own stream and, for a member of a live tenancy
  in `membership` signing (the ledger's `tenantOfIdentity` rule: `tm.m`, the hash, not revoked, not stopped, a sub's
  parent not stopped), names its one valid shard.
  Anyone else sends exactly as before. With the optional, highly recommended fee cap (`maxTenantFee`) the transfer is the
  tagged form with the cap as `maxFee` (and `$r.tenant` while the shard copies are not all current, M3); a cap below
  the quoted fee is refused before signing. With no cap it is the tag-free form (`{version[, parentVersion]}`, no id,
  no bound; the ledger refuses a fee above 3% of the amount). A self-added tag the ledger refuses only because tag-free fees are off
  (a shard named without an id, a co-sign raise, a spending-policy key, a shard out of credits) is sent once more
  untagged. New pure functions mirror the reference: `membershipTenancyId`, `identityTenancy`, `isSwitchOffTagRefusal`, `proposalEscrowShard`, `feeBoundShape` (exported with a `tenant` prefix).
- R2: confirming a co-sign proposal whose tenancy fee is held in escrow (`tenantFee.state` "held") names that shard as
  `$o.tenant`; the proposal carries it (`TransferProposal.tenantFee`).
- Vectors: `tenant-tag.json` gains `identityTenancy` (28), `switchOffRefusals` (8), `escrowShards` (7) and
  `feeShapes` (13).
- Review follow-ups: a switch-off refusal that arrives after a transport failure is never retried untagged (the first
  send may have committed); after a switch-off retry the client sends untagged for 5 minutes without reading the
  tenancy (in memory, per client, never persisted; a change in the membership record ends it; an untagged send under that memory refused "name its shard", the switch now on, clears it and is sent once more, tagged, in the same call, and when that fresh read finds no usable tenancy the refusal is thrown with no second send, in every port alike; a send with a fee cap skips the memory, since the capped form names the tenancy id and the ledger accepts it with the switch off); a tenancy whose fee
  config the builder cannot use is sent untagged (the ledger decides) instead of blocking the send. `requests.json` and
  `results.json` are regenerated with the own-stream node read (`POST /a/stream`), which every harness now answers.

### Added: `VarnirError.beforeSigning` on payInvoice refusals (2026-11-30)

- `payInvoice` sets `beforeSigning: true` on every refusal it raises before signing, by where it was raised, never from
  message text. It is absent on everything after signing (a ledger rejection, `OUTCOME_UNKNOWN`, `ALREADY_SETTLED` from a
  lost reply, a transport failure). A wallet should say "nothing was paid" only on it: a hostile entry node can put "Nothing
  was signed." in a rejection's text. TypeScript only; the eight ports do not have it yet.

### Changed: no membership lease (2026-11-30)

- A tenancy membership has no lease any more (testnet contracts 1.0.168). The client no longer reads `tm.expires`: a member is judged on the record's hash and the
  tenancy's `revokedBefore` only, for a tagged transfer, a member-signed invoice, and paying an invoice as a member.
  A record past `expires` is still a member (it used to be refused with `TENANT_MEMBERSHIP_EXPIRED` or paid untagged).
  `TENANT_MEMBERSHIP_EXPIRED` is kept but no longer raised. The shared `tenant-tag.json` and
  `pay-invoice-tenancy.json` vectors gained the lease-less cases. The client assumes the lease-less ledger contracts that testnet runs.

### Invoices: quote a payment before signing it, and bind it to the fee shown

- **Added:** `VarnirClient.quotePayInvoice(invoiceId, {expireAt?, tenant?, asMember?, publicKeyHex?})`: what
  `payInvoice` would sign (the invoice's kind, `payerTenantId`, `serviceFee`, `payerFee`, `shardIds`), read and checked
  through the same code path with the same refusals, and nothing signed. It needs no owner key, so a wallet window can
  run it before its approval opens. The approval check (co-signer, treasury, a key's spending policy) runs only with
  `publicKeyHex` (that key's listing is read); `payInvoice` runs it again either way. New types `QuotePayInvoiceOptions`
  and `VarnirInvoicePayQuote`.
- **Added:** `payInvoice(id, {maxPayerFee})`: the most the payer's own tenancy fee may be. A higher fee when the payment
  is built (the tenancy changed its rule since the quote was shown) is `PRICE_TOO_HIGH`, before signing. TypeScript only
  for now: the eight ports have no wallet window that needs it.

### Invoices: pay a tenancy invoice from a ledger balance, and pay as a tenancy member

- **Changed:** `VarnirClient.payInvoice(invoiceId, {expireAt?, tenant?: {id}})` pays tenancy invoices too. A tenancy invoice names its creator's shard as
  `$o.invoiceTenant`, worked out from the shards' own fee config copies as the contract proves it, and enters at the
  tenancy's node. It is refused before signing, with the retryable `NODE_UNREACHABLE`, when that shard cannot be worked
  out or the tenancy cannot price the payment (no usable copy, no `invoice.service` credit price). A malformed tenancy
  invoice is paid naming no shard, as the ledger pays it with no tenancy fee.
- **Changed:** a tenancy member always pays tagged, for hub invoices too: automatically for a member of the invoice's own
  tenancy, otherwise only with `tenant: {id}`. Without it the payment is refused (`VALIDATION`) and is never sent untagged.
  The tagged payment is `buildMemberPayInvoice` (the payinvoice drill's shape). The balance must cover the amount plus the
  payer's tenancy fee. A member of a tenancy that signs live is refused (`TENANT_NEEDS_GATEWAY`). A payment that names a
  tenancy and would need a co-signer's or treasury approval, or a tagged one from a key with a spending policy, is refused
  (`VALIDATION`). An untagged hub payment of a hub invoice is unchanged, and may still be raised as a proposal.
- **Added:** the result's `serviceFee` (the most the invoice's tenancy takes), `payerFee` (the payer's own tenancy fee,
  debited on top) and `shardIds` (`invoice`, `payer`). New exports: `buildMemberPayInvoice`, `buildPayInvoice({invoiceTenant})`,
  `payInvoicePayerTenancy`, `payInvoiceApprovalProblem`, `invoiceTenancyOf`, `invoiceCreatorShard`, `invoiceUnpriceable`
  (a copy of minigate's hold-invoice rules), `payInvoiceDocProblem(..., {tenancy: true})`, and
  `payInvoiceFundsProblem(..., payerFee)`. Without `{tenancy: true}`, `payInvoiceDocProblem` still refuses a tenancy
  invoice, as the agent server and the eight ports expect.
- **Changed:** a payer whose membership record names another tenancy has that tenancy read with agreed reads. A record
  that tenancy revoked, or a tenancy that does not exist, pays untagged; a suspended tenancy is refused
  (`CONTRACT_REJECTED`). The lease and the shard copy are judged at the payment's `$expire`. The key's spending policy
  is read from the identity's agreed `restrictions`; a key not found among the identity's keys is the retryable
  `NODE_UNREACHABLE`. An untagged payment of a sub-tenancy's invoice enters at the family root.
- **Added:** `payInvoice({asMember: 'refuse'})` and `payInvoiceMemberHereProblem`, for a caller that cannot name a
  tenancy or show a member's fee. A payer with a live membership record is refused: "paying invoices from the balance
  as a tenancy member is not available here yet. Pay the invoice's address on L1. Nothing was signed." The wallet
  window (`invoice-pay`, at preview and at signing) and the agent server's `pay_invoice` pass it. **Regression:**
  members can no longer pay hub invoices there (they used to sign untagged) until stages C and F.
- **Added:** shared vectors `pay-invoice-tenancy.json`
  (`generate-pay-invoice-tenancy.ts`), a separate file so the ports' `pay-invoice.json` guards (3 builds, 41 checks)
  stay as they are. TypeScript only; the other eight SDKs still refuse tenancy invoices. Not yet proven live.

### Invoices: pay one from a ledger balance

- **Added:** `VarnirClient.payInvoice(invoiceId)` and `buildPayInvoice`: Varnir.CryptoTransfer `payinvoice` for an open hub
  ledger invoice, signed by the payer's owner key. The invoice, its wallet's index, and the balance are read from agreed
  ledger nodes first; not open, expired, self-pay, a held (reserved) payment, a tenancy invoice (not built: pay on L1) and
  a balance below the amount are refused before signing. Returns `{invoiceId, umid, held, holdId?, holdUntil?, proposal?}`.
  While the ledger switch `payInvoice.enabled` is off the ledger refuses it. `send()` is unchanged and never routes here.
  TypeScript only; the other eight SDKs are not built. Not yet proven live.

### Invoices: reserved entries and the cancel of a held invoice payment

- **Changed:** `speedUpTransfer` of a held ledger payment of an invoice (`payinvoice`: the hold stream records `invoice`) is refused with `VALIDATION` before anything is signed or any code attempt is spent. Its release needs `$o.wallet`, `$o.invoice` and (tenancy invoice) `$o.invoiceTenant`, which this call does not name; wait for the hold to end, or `cancelHeldTransfer` it. Any other hold's speed-up is unchanged. Not yet proven live.
- **Changed:** `openInvoicesOf` and `nextFreeInvoiceAmount` keep a wallet index entry that carries `reserved: <l2.hold
  id>` (a held ledger payment of the invoice, `Varnir.CryptoTransfer` `payinvoice`), also past its expiry, as
  `Varnir.Invoices` `openIndexOf` does: its amount counts as taken, so the next free amount is never one the ledger
  refuses as `INVOICE_AMOUNT_TAKEN`. `openInvoicesOf` entries carry `reserved` when set. An entry with no string
  `invoiceId` no longer counts as taken (the ledger refuses such an index as malformed anyway).
- **Changed:** `cancelHeldTransfer` names the invoice's wallet as `$o.wallet` when the hold is a held payment of an
  invoice (the hold stream's `invoice.wallet`), which the contract requires so the reservation is cleared; any other
  hold's cancel is unchanged. New export from `withdrawal-hold`: `heldInvoiceWallet`. `speedUpTransfer` of such a hold
  is not handled yet (it also needs `$o.invoice`, and `$o.invoiceTenant` for a tenancy invoice). Paying an invoice from
  a balance is not live (contract switch off). Not yet proven live.

### Invoices: the deposit minimum on `createInvoice`

- **Added:** `createInvoice` refuses an amount below the network's deposit minimum (`depositMinimum`, the published
  defaults l1-relay and minigate apply) with `VALIDATION` before a wallet is listed or claimed and before anything is signed (a named wallet id and the token registry are read first): "The minimum
  payment on Tron Nile is 0.1 TRX. Smaller deposits are not registered, so this invoice could never be paid. Nothing
  was signed." The ledger's `create` does not check it. Exported
  as `ledgerInvoiceMinimumProblem`; `entryUmidCandidates` is exported too. `invoiceAsset` returns the symbol as a third
  element. Not yet proven live.
- **Added:** shared vectors `invoices-followups.json` (`generate-invoices-followups.ts`):
  entry umids, tenancy invoice terms, the member-signed create, the deposit-minimum refusal, for the other ports.

### Invoices on the ledger: `createInvoice`, `cancelInvoice`, `registerInvoice`

- **Changed (breaking):** `createInvoice` creates the invoice ON THE LEDGER (`Varnir.Invoices` `create`, config
  `contracts.invoices`, the testnet id set), the port of the Python reference: one wallet (`chain`, `walletId` or `newWallet`; listed wallets reused lazily, one claimed only when every
  listed one was read and found unusable), one asset (`currency`: native, address or unambiguous symbol, address and
  decimals from the token registry stream by an agreed node read, never a gateway), `expiresAt` / `expiresIn`,
  `onAmountTaken` ('refuse' default, or 'nextFree'; the next free amount is computed locally, never taken from a
  node's message, at most 50 above the asked one), and the retry token `fixedExpireAt` (lookup of the first call's
  invoice before anything is signed; a past token only looks; a token call never claims). The pay-to address is the
  wallet's agreed ledger state. Invoice reads need 2 agreeing ledger nodes unless the invoices contract is the
  testnet's (`allowSingleNodeInvoiceReads` for a private ledger); no gateway fallback. The result adds `address`,
  `chain`, `token`, `amount`, `rawAmount`, `amountAdjusted`, `walletId`, `expiresAt`, `umid`, `registered`,
  `registrationError` (and `tenant`). Errors: `OUTCOME_UNKNOWN` / `NOT_FOUND` with the shared wording,
  `error.nextFreeAmount` (only where the SDK computed it) and `error.walletId` (a wallet this call claimed).
- **Retry token and Transaction Exists:** a clean `Transaction Exists` on a create (an identical rebuilt create:
  classical keys at any build, every key at network build 51103 or more) is never `CONTRACT_REJECTED`: with the
  token the SDK returns the first invoice (fresh lookup, then the entry's umid under both build rules,
  `entryUmidCandidates`), or `ALREADY_SETTLED` with `error.invoiceId` once it is paid, cancelled or expired; without
  the token, or when the invoice is not readable as ours, `OUTCOME_UNKNOWN`. The same after a transport failure. A tenancy is read only after the retry
  scan missed (before any claim without a token). Errors after a signed, refused create say "Every create this call
  signed was refused, so nothing was committed." `cancelInvoice` checks `fixedExpireAt` (future, at most 30 minutes).
- **Added:** member-signed tenancy invoices: a tenancy member whose tenancy's current invoice fee rule has
  `memberSigned: true` gets the tenancy's tag with the fee terms that apply now, its shard as an unsigned
  `$o.tenant` and `$r.tenant`, signed by the member alone. Any other member is `TENANT_NEEDS_GATEWAY` before signing.
- **Added:** `cancelInvoice(id, {fixedExpireAt?})` (NOT_FOUND only on an agreed absence, NOT_OWNER, ALREADY_SETTLED;
  a refusal after a lost reply re-reads the invoice) and `registerInvoice(id, {name, ...})` (the scanner's display
  copy; retried while the scanner lags; a refusal after the ledger committed returns `registered: false`).
- **Renamed:** the old scanner-only call is `createScannerInvoice` (`CreateScannerInvoiceOptions`: `wallets` /
  `newWallets`), unchanged, for a network without ledger invoices; `createInvoice` with `wallets` / `newWallets`
  is `VALIDATION` naming it.
- **Added:** `buildInvoiceCreate` / `buildInvoiceCancel` take `expireAt`; `parseInvoiceAmountTaken`,
  `INVOICE_DEFAULT_TTL_MS`, `TESTNET_INVOICES_CONTRACT`, `invoiceWalletProblem`. The shared
  `invoices.json` vectors run here too (`test/invoices-vectors.test.ts`); the Python test matrix is
  `test/ledger-invoices.test.ts`.

### Fixed: a Tron base58 token address resolves against the registry

- **Fixed:** `getToken`, `send` (on L1), `transferOnLedger`, order legs and `marketOrder`'s want side now resolve a Tron base58 `T…` token address. The registry keys every token by 40 lowercase hex characters, so on a Tron network the address is decoded (base58check, 21 bytes, version `0x41`) to that form; before, it was only lowercased and was refused as "not in the token registry". A bad checksum, version or length is `VALIDATION` ("not a valid Tron address"), and a Tron address on any other network is `VALIDATION` ("a Tron address is not a token on <network>"); both come before the registry is read and before anything is signed. `getToken` throws that `VALIDATION` instead of returning null. Hex, `0x`, upper-case and `41`-prefixed spellings, and every EVM network, are unchanged; `normaliseTokenAddress` itself is unchanged. Pinned by `test/registry-base58.test.ts` against a trimmed copy of the live testnet registry.

### Invoices on the ledger: the building blocks (recorded 2026-11-27)

- **Added:** `buildInvoiceCreate` and `buildInvoiceCancel` (the unsigned `Varnir.Invoices` `create` and `cancel`, `$expire` stamped; a tenancy invoice carries the tag the creator signs, with the shard as `$i.tenant`, or as `$o.tenant` when `memberSigned`), `invoiceIdOf` (the invoice id from the create's umid), `invoiceIndexKey`, `invoiceToken`, `nextFreeInvoiceAmount` and `openInvoicesOf` (a wallet's `openInvoices` index), `invoiceTermsFor` (a tenancy's invoice fees, clamped to Varnir's ceiling) and `invoiceQuote` (what a payment pays), from `src/invoices.ts`. The shared `invoices.json` vectors the other SDKs test against are generated from them (`generate-invoices.ts`).
- **Not changed:** `createInvoice` is still the scanner-only call (`POST /api/invoices`), which a scanner with invoices on the ledger (the testnet, from 2026-11-26) refuses with `409 INVOICE_ON_LEDGER`. This client does not create or cancel ledger invoices itself yet; the Python, Go, Rust, JVM, .NET, Dart and PHP SDKs do.

### `cancelOrder` carries the signed order

- **Added:** `cancelOrder(orderHash, {order})`: the signed order (as `createOrder` returned it) is sent as `$i.maker.order`, so Varnir.Swap 1.0.164 records its `expire` and prunes the marker a day after the order expires. An order that does not hash to `orderHash` is refused with `VALIDATION` before signing. Optional: without it the cancel is hash-only, as before.

### Added: the tenant deposit fee

- `tenantQuoteDepositFee(rule, assetKey, amount, first)`, `tenantDepositFeeCharged(walletState, current, ceiling, assetKey, amount)` and `tenantParseDepositFeeRule(walletState)` (src/tenant-tag.ts): the tenant deposit fee on one credited amount (max(floor(amount x bps / 10000), min), plus the activation on a wallet's first credited deposit, never more than half the amount), what the ledger charges (the lower of the wallet's `depositFeeRule` snapshot and the tenant's current rule clamped to Varnir's ceiling; the snapshot only on a wallet of the rule's tenant, the activation derived from the wallet: its snapshot row has one and `depositFeeActivated` is unset; a hex token looked up in lower case; a malformed row is no row), and reading the snapshot off a wallet's state. Pinned by the shared `deposit-fee.json` vectors.

### `consolidate()` removed

- **Removed:** `consolidate()` (the gateway route was removed; consolidation runs inside the gateway), with its
  `ConsolidateOptions` and `VarnirConsolidation` types. Its request vector is gone from `requests.json`.

### Bounded memory of held transfers

- **Fixed:** The client's memory of held transfers no longer grows without bound in a long-running process. `waitForTransfer` drops an entry when it sees the hold released, and `speedUpTransfer` (on release) and `cancelHeldTransfer` drop the one they act on; entries older than a hold lasts (24 h) are evicted on the next insert; at most 1,000 are kept, oldest first. Forgetting a hold is a direct lookup, not a scan. A hold that `waitForTransfer` sees cancelled elsewhere is still remembered (until it ages out), so a repeat `waitForTransfer` still rejects at once. No public API change. (Ported to every SDK.)

### Recovery: an empty `target` is no record

- **Fixed:** a recovery record whose `target` is an empty string is no record: `getRecovery` answers `null` and
  `submitRecoveryCodes`, `finalizeRecovery` and `expireRecovery` throw `NOT_FOUND`, rather than signing
  `$o.target.$stream: ""`. The .NET port already read it this way; every port now does. Pinned by two new
  `results.json` cases, with seven more pinning the record read's walk past a 403, 404, 429 or 500 to the next gateway.

### Prediction markets client (`client.markets`)

- **Added:** `VarnirClient.markets` (`VarnirMarkets`, src/markets.ts): list a
  tenant's markets, read one with its `finality()` status and trade block, the
  book and depth, positions, eligibility; sign, post and cancel market orders,
  `mintPair`, `mergePair`, `redeem`, `dispute`, `resolveVote`, and the signed
  `joinMarkets` / `leaveMarkets` access request. Every write is signed with the
  identity key, stamped with `$expire`, and entered at the market's node.
  Stream reads come from the ledger nodes with at least two agreeing: an
  unreadable stream throws `NODE_UNREACHABLE` (never "absent"), and each market
  carries `confirmed`. `markets.cancelOrder` refuses an exchange order.
- **Added:** `listMyOrders()` entries carry `kind: 'exchange' | 'market'`.
- **Added:** the pure rules (src/markets-rules.ts): `buildMarketOrder`,
  `marketOrderHash`, `checkMarketOrder` (the matcher's refusal words),
  `marketFinality`, `marketTermsFrom`, `marketTradeBlock`,
  `marketPartyRefusal`, `marketsDirectoryId`, `marketEligibilityKey`.
- **Added:** `contracts.markets` in the network config (testnet id set).
- **Added:** `VarnirClient.getOrderStatus(orderHash)` (`POST /order/status`)
  and `listMyOrders()`.
- Vectors: new `markets.json` (generate-markets.ts); no existing vector changed.
- **Fixed:** `VarnirClient.cancelOrder(hash)` given a prediction-market
  order's hash wrote Varnir.Swap's marker and left the market order live. It
  now looks the hash up in the book (`/book/orders`) and refuses a market order
  with `VALIDATION`, pointing to `client.markets.cancelOrder`. The book read
  waits at most 2.5 s in all; a book that cannot be read in that time does not
  block cancelling an exchange order. `cancelOrder(hash, {exchangeOrder: true})`
  skips the read for a caller that knows the hash is its own exchange order
  (the market-maker uses it).

### Fixed

- `submitRecoveryCodes`, `finalizeRecovery` and `expireRecovery` no longer read an unreadable recovery record as a missing one. A record the gateway says is not there is a `VarnirError` `NOT_FOUND` (it was a plain `Error`, same message); a read that failed (no gateway answered, a non-2xx from every gateway, a timeout) is `NODE_UNREACHABLE`, retryable, with the read error as the standard `cause`. `VarnirError` takes an optional `cause` for this. Nothing is signed or sent in either case. `getRecovery` itself is unchanged: it still answers `null` for any failure. Pinned by nine new `results.json` cases.

## 0.9.0 - 2026-11-12

Version 0.9.0 in `package.json` (minor: new exports, transport behaviour change). This release folds in everything that was Unreleased under 0.8.0.

### Node reads default to one node; 2-of-N agreement is opt-in

- **Changed:** `nodeReadQuorum` now defaults to 1 (`DEFAULT_NODE_READ_QUORUM`
  is 1). Reads go to ONE node, the first in `ledgerNodes` order; the next node
  is asked, for the ids still unanswered, only when a node gives no usable
  answer (transport failure, timeout, non-2xx, not a JSON array, over the size
  caps, the stream or its meta locked, no string `_rev`, or a document that
  cannot be canonicalised). A node's "not found" is its answer: no other node
  is asked. All nodes failing is `TENANT_READ_FAILED` as before. The ledger
  re-checks the tenant, shard, fee and membership and refuses a fee above the
  signed `maxFee`, so a wrong single-node read costs a refusal, never funds.
- **Unchanged:** `nodeReadQuorum` >= 2 is strict mode with exactly the
  previous rule (every node at once, that many must agree).
- **Changed:** `nodeReadQuorum` accepts any whole number >= 1 (was >= 2); 0,
  negatives and fractions still throw.
- Vectors: every `nodeReads` case carries `quorum`; the old cases are quorum 2,
  new quorum-1 cases pin `expected.requests` (each request in the order sent).

### Tenant reads straight from the ledger nodes (matrix ranked step 1)

- **Changed:** `transferOnLedger({tenant})` no longer reads through a Varnir
  gateway. The tenant master, a sub-tenant's parent and the identity's own
  `tm` are read from every node in `ledgerNodes` with `POST /a/stream`
  (`{"$streams": [id, "<id>:stream"]}`), in parallel with a per-node timeout,
  and used only when at least 2 nodes return the same `_rev`, meta `umid` and
  content. Disagreement, fewer than 2 answers or not found is
  `TENANT_READ_FAILED` (same code as before; the message now says what each
  node answered). No gateway request is made unless the new option asks.
- **Added:** `VarnirClientOptions.nodeReadQuorum` (default 2, at least 2; now default 1, see above) and
  `VarnirClientOptions.nodeReadGatewayFallback` (default `false`: read a
  stream that reaches no quorum through the gateways' `/console/stream`).
- **Added:** `readStreamsFromNodes`, `nodeReadCanonicalJson`,
  `DEFAULT_NODE_READ_QUORUM`, `DEFAULT_NODE_READ_TIMEOUT_MS` and the types
  `NodeReadOptions`, `NodeReadResult` (node-read.ts).
- Vectors for the other eight SDKs: `tenant-tag.json`, shared with the Python SDK.

### `leaveTenant()`

New `VarnirClient.leaveTenant({tenantId?})`: sends Varnir.Tenants `leave`,
signed by the identity alone, with its own stream as the only input. Resolves
`{umid, alreadyLeft}`; the ledger's "nothing to leave" is `alreadyLeft: true`
(a resend after a lost reply), other refusals throw `LedgerRejection`, bad
input and a missing contract id throw `VALIDATION`. New
`membershipMasterOf(tm)` reads the master id `m` off a membership record. New
optional `VarnirContractIds.tenants` (no named network carries it yet).

### Owner-only gate refusals mapped

- **Changed:** `classifyRejectionMessage` maps the testnet contracts' new refusals: "… needs exactly one stake-100
  owner key …" (CryptoTransfer owner send) and "… an owner trade needs exactly one …" (Swap) to `NOT_OWNER`;
  "Onboard - extraIdentities is not accepted …" and "Recovery start - carryKeys may only name stake-0 or stake-80
  keys" to `VALIDATION`. They used to fall through to `CONTRACT_REJECTED`.

### Tenant-tagged transfers in membership signing

- **Added:** `transferOnLedger({..., tenant: {id}})` sends a tagged transfer
  for a tenant the identity joined, with no tenant-gateway signature. It reads
  the master and the identity's own `tm` record through the Varnir gateways,
  refuses early with the new codes `TENANT_NOT_MEMBER`,
  `TENANT_MEMBERSHIP_EXPIRED`, `TENANT_NEEDS_GATEWAY` and
  `TENANT_READ_FAILED` (an empty read, never "not a member"), and returns the
  quoted fee as `result.tenant`. See the README.
- **Added:** the pure helpers, `tenant`-prefixed at the package root:
  `tenantShardIndex`, `tenantShardStreamId`, `tenantShardIndexFor`,
  `tenantAllShardIndexes`, `tenantShardsSynced`, `tenantQuoteFee`,
  `tenantAdjustedBase`, `tenantQuoteSplit`, `tenantSigningMode`,
  `tenantMemberHash`, `tenantMembershipProblem`,
  `buildTenantMembershipTransfer`, and `TENANT_RESERVED_BASE`,
  `TENANT_PRIORITY_SHARDS_MAX`, `TENANT_COPY_EPOCH`,
  `TENANT_COPY_LEASE_MARGIN_MS`. They moved here from Varnir's tenant gateway, which now imports them, so the gateway and the SDK
  build the same transaction.

### `$expire` on every transaction

Activeledger 5.1 hybrid nodes refuse to relay a transaction without
`$tx.$expire`, and without it a resend gets a new umid instead of being caught
as a duplicate.

- **Added:** `LEDGER_TX_TTL_MS` (3 minutes), `stampExpiry(body, fixedExpireAt?)`
  and `ensureExpiry(body)`, the helper `VarnirClient` already used internally.
  Import them rather than restating the window.
- **Changed:** `NodeTransport` / `WebTransport` (`/node`, `/web`)
  `signTransaction` (and so `signAndSend`) now stamps `$expire` on a body that
  has none and no signatures yet, and refuses one that already carries
  signatures but no `$expire` ("body has signatures but no $expire"), since
  adding it would void those signatures. `signTransaction` is now `async`.
- **Changed:** `NodeTransport` / `WebTransport` `onboardKey` no longer calls
  the SDK's `KeyHandler.onboardKey` (which signs with no `$expire`). It builds
  the same default-namespace onboard with `$expire`, sets `key.identity`, and
  rejects when no identity was created, as before.

### Added

- Wallet check (docs page [`sdk/wallet-check`](https://docs.varnir.site/sdk/wallet-check)).
  - **`checkWallet({address, chain?, depth?, premium?, refresh?, maxPrice?,
    ref?, onProgress?, signal?, fetch?, fetchOptions?})`** checks a TRON
    address end to end and returns a `WalletCheckResult` (`{id, report,
    score, band, cached, older, checkedAt, depth, price, charged, free,
    share, disclaimer, ref, ...}`). The steps:
    1. Validate the address (base58check).
    2. Quote. Refuse above `maxPrice` before anything is read or paid.
    3. Read TronGrid from this host. The reader is paced; after a 429 or 403
       it uses the signed `/api/check/chain` proxy.
    4. For a Deep dive, re-quote at the size the read found.
    5. Sign a `Varnir.Plans` `holdService` hold with the identity's own key.
    6. `POST /api/check`.

    The score is the backend's; the SDK only carries it.
  - **Idempotent by `ref`.** Every error after the quote carries `err.ref`.
    Calling `checkWallet({address, ref: err.ref})` resumes the same check and
    never charges twice.
  - **Companions:** `quoteWalletCheck`, `listWalletChecks({limit, cursor})`,
    `getWalletCheck(id)` (null when there is none), `shareWalletCheck(id)` and
    `revokeWalletCheckShare(id)`.
  - **Typed errors:** `WalletCheckNotEnabledError`, `InsufficientCreditsError`,
    `QuoteExpiredError`, `HoldRejectedError`, `PriceTooHighError`,
    `UploadRejectedError`, `RateLimitedError`, `ChargePendingError` (carries
    `id` and the result) and `WalletCheckUnavailableError`. All subclass
    `WalletCheckError extends VarnirError`, with new `VarnirErrorCode`s and
    `retry` guidance.
  - **Strict parsing:** a malformed answer is refused, never passed on.
  - **Exports:** the chain reader on its own (`fetchTronUpload`), the
    disclaimer (`WALLET_CHECK_DISCLAIMER`), `parseCheckRef` and
    `walletCheckSize`.
- `VarnirContractIds.plans` / `plansConfig`: Varnir.Plans and its config
  stream. They are set for testnet.

### Changed

- `createWallet` names this identity on its gateway claim (`?identity=`). An
  account that already owns more wallets than its plan allows is refused with
  a `PLAN_LIMIT` `VarnirError` (its `planLimit.over` is true) instead of
  trying every gateway.
- `createInvoice({newWallets})` wallets are single-use invoice wallets.
  - **Marking:** each new wallet's AssignOwner `$o` entry now carries
    `invoice: {asset}`. The asset is `'native'` for a native-coin invoice and
    `'token'` for a USDT invoice.
  - **Price:** the ledger charges each one the Standard wallet price plus the
    Economy weight of one payout of that asset on its chain, less the plan's
    discount. On testnet a Tron USDT invoice wallet costs 310 credits.
  - **Sign-up:** an invoice wallet is never the free sign-up wallet.
  - **Key type:** `newWallets.keyMethod` is now typed `'standard'` only. The
    ledger refuses an Advanced invoice wallet, so `'mpc-tss'` from JavaScript
    is refused with an error before any wallet is claimed. It used to be
    passed through.

### Added

- `createInvoice({newWallets: {chains, keyMethod}})` gives an invoice its own
  brand-new wallets, one per chain, instead of existing ones, and returns them
  on `invoice.wallets`. Each invoice then has its own deposit address, so
  open invoices for the same amount never collide. Give `wallets` or
  `newWallets`, not both; a native-coin invoice takes one chain.
- Approved exchange orders (treasury trading design, 5.14). An order that
  needs a second key's approval (a treasury identity's non-owner key over
  `requiresTreasury`, or a key over its own `coSignOver`) goes through these
  methods:
  - `proposeOrder(opts)` raises it on the ledger and returns
    `{status: 'awaiting_approval', proposal, ...}`.
  - `approveOrder(proposalId)`, called by a different key with stake 80 or
    more, moves the order's whole give into a hold on the identity's own
    stream, and the gateways book it from there.
  - `voidOrderProposal(proposalId)` retires an unapproved proposal.
  - `releaseOrderHold(orderHash, owner?)` returns a hold whose order can no
    longer settle.
  - `getOrderProposal(id)` and `listPendingOrderApprovals()` read proposals.
  - `placeOrder(opts)` signs an order and either posts it (`status:
    'posted'`) or, when it needs approval, raises it with `proposeOrder`.
    `createOrder` is unchanged: it still only signs.
- `VarnirBalance.held`: what approved orders hold on that asset. It is not
  part of `raw` (approval moved it out of the balance) and is not counted
  again in `reserved`. An asset that is only held still appears, with `raw`
  `"0"`. A recovered identity reports nothing held; its holds moved with it.
- `postOrder` surfaces a gateway's `APPROVAL_REQUIRED` refusal as
  `VarnirError` `TREASURY_GATED`.

- `VarnirChain.BitcoinSignet` (`btc-signet`): Bitcoin Signet, on
  `VARNIR_NETWORKS.testnet.chains` beside `btc-testnet4`. Same address format
  as testnet4 (`tb1...`, `m`/`n`/`2` base58); a mainnet or regtest address is
  refused on it the same way. Signet blocks are signed by a fixed set of
  operators and include transactions, so payouts confirm at the usual pace;
  testnet4 is currently mined mostly by bots producing empty
  minimum-difficulty blocks, so its transactions can wait a long time.

### Changed

- `send()` now checks the destination for the requested network before the
  by-address lookup and before signing, and refuses with `VALIDATION` (nothing
  is looked up, signed or sent). Inputs now refused that were passed through
  before: a mixed-case EVM address with a bad EIP-55 checksum; an address with
  surrounding whitespace; an EVM address without `0x`; a Tron address in its
  42-hex `41...` form (only the `T...` base58check form is a destination);
  an upper-case 64-hex identity id (identity ids are lower-case); an identity
  id under `settlement` `l1` (it is a ledger target, not an L1 address); an
  address of the wrong family for the network (a Tron address on an EVM
  network, an EVM address on Tron or Bitcoin, a mainnet Bitcoin address on
  testnet4); and any network whose family has no destination rules (Solana
  today), which fails closed. A send with no destination is refused too where
  the type allows it. Core contract section 5.2.

### Changed (scanner API, no SDK code change)

- `createInvoice` with a native coin (`currency: "native"`), or a token that
  is not a USD stablecoin, now needs every wallet on ONE network: wallets on
  more than one network are refused with HTTP 400 ("An invoice in a native coin
  or a non-stablecoin token accepts wallets on that coin's network only.").
  Stablecoin invoices may still span networks. The scanner also accepts a
  `currencies` list (several USD stablecoins, each payable as the full amount),
  which this SDK does not send yet.

### Added

- Bitcoin: `send()` signs `SendOptions.speed` into `$i.owner.speed` on a
  Bitcoin network, because there the speed sets the fee-rate cap
  Varnir.CryptoTransfer holds (`btcPreSignHold`) and the rate minigate signs
  at. Omitted, nothing is added and the contract's default applies, now
  exported as `BITCOIN_DEFAULT_PAYOUT_SPEED` (`'instant'`); the result's
  `speed` says so. Other networks are unchanged (their `$i` carries no speed).
  TypeScript only for now: the six ports have no Bitcoin send yet.
- `VarnirChain.BitcoinTestnet4` (`'btc-testnet4'`, ledger code the same
  string, pool symbol `btc`, 8 decimals) is in `VARNIR_CHAINS`, so
  `chainConfig('btc-testnet4')` and `chainFromLedgerCode('btc-testnet4')`
  resolve and `VarnirChainInput` gains `'btc-testnet4'`. It is NOT in
  `VARNIR_NETWORKS.testnet.chains` while its registry entry is disabled, so a
  client still offers no Bitcoin wallets. The registry entry gains
  `pool: {symbol: 'btc'}`; every pool list reads enabled entries only.
- Signed messages, Varnir's `personal_sign`: `signMessage(message, privateKeyHex)`
  and `verifyMessage(message, signature, publicKey)` over
  `"\x19Varnir Signed Message:\n" + byteLength + message` (EIP-191's shape), for
  every key type. The scanner's Verified Signatures page checks them against an
  identity's keys.
- Arbitrum Sepolia is a chain: `VarnirChain.ArbSepolia` (`'arb-sepolia'`, its own
  ledger code).
- Polygon Amoy is a chain: `VarnirChain.PolygonAmoy` (`'polygon-amoy'`, its own
  ledger code).
- Base Sepolia is a chain: `VarnirChain.BaseSepolia` (`'base-sepolia'`, its
  own ledger code), in `VARNIR_CHAINS` and the testnet's `chains`.

## 0.7.0 - 2026-09-28

### Fixed

- `confirmTransfer` no longer throws "This identity owns no wallet on …" for
  an on-ledger transfer proposal (`entry: 'transfer'`). That proposal credits
  its stored recipient and pays no L1 wallet, so no wallet is looked up; the
  result's `wallet` is set only when one was passed. An L1 withdrawal
  proposal still resolves a wallet and still refuses when the identity owns
  none on the proposal's chain.

### Changed

- `@activeledger/sdk-node` and `@activeledger/sdk-web` `^2.5.1` → `^2.6.0`
  (the Activeledger v5-era SDK). Client-side only: `LedgerEvents` is
  deprecated upstream (not used here) and three onboarding fixes land. The
  `$i` shape `buildOnboardKeyTx` builds (`publicKey` + `type`) is unchanged,
  so `pq-keys.ts`'s mirror of it still holds.

### Added

- Plan limits: a create refused by an off-ledger plan cap (`createInvoice`
  over the plan's pending invoices, `postOrder` over its open orders) throws
  `VarnirError` code `PLAN_LIMIT`, with `.planLimit` (`limit`, `planId`,
  `count`, `cap`, and `stale` when the plan couldn't be read). The plan table
  and refusal helpers are re-exported from the new `@varnir/plan-limits`
  package (`PLAN_LIMITS`, `parsePlanLimit`, `planLimitMessage`), which this
  package now depends on - publish it first.
- New-recipient withdrawal hold, **inert
  until Varnir.CryptoTransfer's hold kill switch is turned on**: a send whose
  ledger response carries no hold behaves exactly as before, with the same
  requests.
  `VarnirTransfer.hold` (`TransferHold`: `id`, `until`, `state`, `reason`,
  `emailed`, `kind`, `attemptsLeft`) is set on a held L1 withdrawal and a
  held ledger transfer, read from `$responses` or, failing that, from the
  streams the transaction created (one read each, the same reads the
  proposal check already made). `transferOnLedger` returns `hold` too.
  New methods: `getTransferHold`, `speedUpTransfer(holdId, code)` (owner
  key), `cancelHeldTransfer(holdId)`, `getWithdrawalHoldSetting()`,
  `setWithdrawalHold(enabled)` (returns `effectiveAt`; off is owner-only and
  takes 24 hours), `learnKnownAddresses(signStreamIds, {ledgerTransferUmids})`.
  `waitForTransfer` accepts the transfer itself and throws `WITHDRAWAL_HELD`
  at once for a held payment instead of polling for a day. A held L1 send
  still records its payout speed. New error codes `WITHDRAWAL_HELD`,
  `HOLD_CODE_INVALID`, `HOLD_SPEEDUP_LOCKED`, `HOLD_OWNER_KEY_REQUIRED`,
  `HOLD_NOT_ACTIVE`; `VarnirError.holdId`/`.holdUntil`. Helpers
  `withdrawalHoldKey`, `ledgerHoldKey`, `normaliseHoldCode`,
  `isPlausibleHoldCode`, `readWithdrawalHoldSetting`, `parseTransferHold`,
  `parseHeldUntil`. Shapes, entry inputs and refusal strings match the
  contract as built (`speedUpTransfer` on a ledger hold also names the
  recipient as `$o.recipient`; the ledger records only a sent email, so
  `emailed` read off a stream is `true` or `null`).

- `ref`/`repeat` options on `send()` and `transferOnLedger()`: `ref` is a
  1-256 character payment reference folded into the ledger's repeat-payment
  fingerprint (a different `ref` is a different payment); `repeat: true`
  deliberately bypasses the guard for a genuine duplicate, restricted to the
  stake-100 owner key. Both are appended last on the wire and only written
  when set — a call giving neither signs the exact same bytes as before.
- `VarnirErrorCode` gains `REPEAT_PAYMENT`, thrown when Varnir.CryptoTransfer
  refuses an identical payment committed in the last 10 minutes.
  `VarnirError.priorUmid`/`.priorAt` name the prior payment; `parseRepeatRefusal`
  is exported for parsing the refusal message directly.
- `speed` option on `send()` (`PayoutSpeed`: `'economy' | 'standard' |
  'instant'`, listed in `PAYOUT_SPEEDS`). L1 withdrawals only; Economy is the
  default. Payout speeds are not built on the network yet — every withdrawal
  still goes out immediately at the Standard rate — so the choice is only
  recorded. An L1 result carries `speed`; an explicit speed is also posted,
  best-effort, to `POST /api/withdrawals/speed` (signed by the onboarding key)
  and `speedRecorded` says whether it was stored. It is never signed into the
  `$tx`; an omitted speed sends nothing extra. An unknown value is a
  `VALIDATION` error before anything is sent.
- `verifyWebhookSignature` / `verifyWebhookRequest`, with
  `WEBHOOK_TIMESTAMP_HEADER`, `WEBHOOK_SIGNATURE_HEADER` and
  `WEBHOOK_TOLERANCE_SECONDS`: check an `X-Varnir-Signature: v1=…` delivery
  against the raw body with only the webhook secret — no client needed.
  Synchronous; returns false (never throws) on anything invalid, including a
  timestamp more than 300 s either side of the receiver's clock.

### Fixed

- **A co-sign proposal behind a lagging read.** `send` / `transferOnLedger`
  decided "held or sent" by reading the streams the transaction created, and a
  not-found read meant "not a proposal". Under Activeledger v5's P2P commit the
  gateway can read a node that has not written the commit yet, so a held
  transfer was reported as sent. Every created stream is now re-read with
  backoff (six reads over ~7.75 s), pinned by the generated `readback.json`
  vectors. If one never appears, the call raises the new `OUTCOME_UNKNOWN` error
  code carrying the committed umid: the transaction committed and must not be
  resent. wallet-ui's `classifySendFailure` reads it as "uncertain", and the
  agent server answers 409 telling the assistant to confirm before retrying.

- **`confirmTransfer` on a held on-ledger transfer failed in commit.** The
  confirm named no recipient, so the contract had nobody to credit (engine
  1301). It now names the proposal's stored recipient stream on `$o.to`; the
  contract checks it and restores wallet and address from the proposal.
  `TransferProposal` gains `entry` and `recipient`. A transfer proposal raised
  before the ledger stored a recipient is refused with `VALIDATION`: void and
  resubmit it. Needs the matching Varnir.CryptoTransfer deploy.

## 0.6.0

Requires `@varnir/signing` 0.3.0, released with this version.

The breaking change: a recovery phrase now derives the same key in Varnir as in
every other Activeledger SDK. Before this, Varnir had two derivations of its
own, so the same twelve words produced a different key, and so a different
identity, depending on which SDK read them. Nothing was using the old scheme,
so there is deliberately no legacy reader.

### Changed (breaking)

- **`deriveKeyPairFromPhrase` is now async** and returns `Promise<KeyPairHex>`.
  It derives post-quantum keys (falcon-512, ml-dsa-65) with
  `activeledger-seed-v1`, delegating to upstream's `restoreBIP39Key` rather than
  keeping a copy of the KDF. **The same phrase now gives a different key than
  0.5.0 did.** The compiler catches the async change; nothing catches the
  different key. A caller that stores a phrase must re-derive and must not
  assume the old identity.
- **secp256k1 phrase recovery** (`@varnir/signing`'s
  `derivePrivateKeyFromPhrase`) now returns the BIP-32 **master** key, not the
  `m/44'/1'/0'/0/0` child. The signature is unchanged, so this one is silent.
  For the standard `abandon … about` phrase it now returns
  `0x1837c1be…`, the same key upstream's Go SDK derives.

### Fixed

- **`chainFromLedgerCode` missed `tBNB`.** It upper-cased its input but compared
  it against the configured code as written, and `tBNB` is the only code that
  isn't all capitals. As a result, `getBalances()` returned tBNB balances with
  no chain, amount or decimals; confirming a tBNB treasury proposal threw;
  and `chainConfig('tBNB')` threw. It now compares case-insensitively, as the
  other six ports already did.
- **`verifyPayloadBase64` accepts high-S signatures**, as the ledger does. It
  used to reject them, so a caller signing with a library that doesn't
  normalise `s` (Bouncy Castle, python-ecdsa, Go's `crypto/ecdsa`) had
  roughly half its requests fail. Everything Varnir signs is low-S, so Varnir's
  own clients were never affected.

### Dependencies

- `@activeledger/sdk-node` and `@activeledger/sdk-web`: `^2.1.1` to `^2.5.0`.
  2.4.0 made `restoreBIP39Key` validate the BIP-39 checksum, which the delegated
  phrase scheme relies on; 2.5.0 fixes upstream number formatting. No Varnir
  transaction was affected by the formatting bug.

## 0.5.0

Retires the D1-backed API-key store from this package. Its last remaining
advantage over a ledger key was a TTL, and 0.4.0 plus contract 1.0.66 gave a
ledger authority its own `expire` — validated when it is written, and enforced
by the engine on every ledger transaction. Since then scanner-web's off-ledger
REST auth honours it too, and this package classifies its refusals (`EXPIRED`,
including the unreadable-`expire` case). So the 0.4.0 entry's "a ledger key is
not a complete replacement for a D1 API key with a TTL" no longer holds — that
is what made this deletion possible.

The D1 table had already been drained — every usable key revoked — before this
landed. Nothing was migrated, because there was nothing left to migrate.

### Removed (breaking)

- **`registerApiKey(options)`** — `POST /api/api-keys`. Replaced by
  `addKey({role: 'offledger', scopes, expire})`, which attaches the key as a
  real authority on the identity's own ledger stream. Note the one behavioural
  difference: `registerApiKey` generated a key AND adopted it as the client's
  signing key; `addKey` does neither. Generate with
  `VarnirClient.generateKey()`, attach with `addKey`, and call `useApiKey` if
  you want this client to sign with it.
- **`listApiKeys()`** — `GET /api/users/:id/api-keys`. Replaced by
  `listLedgerKeys()`, which returns every key on the identity with its role,
  scopes, policy, `expire` and `isExpired`.
- **`revokeApiKey(id)`** — `POST /api/api-keys/:id/revoke`. Replaced by
  `removeKey(publicKeyHex)`. The argument changed with it: a D1 row id is not
  a public key, so this is not a drop-in rename.
- **The types `VarnirApiKey`, `VarnirRegisteredApiKey` and
  `RegisterApiKeyOptions`**, which described only those three calls.

A pre-1.0 minor is the breaking bump here, matching 0.4.0's own type-level
break.

### NOT removed — read this before assuming the vocabulary went with them

- **`API_KEY_PERMISSIONS` and `ApiKeyPermission`** are unaffected.
  `invoices:create` / `webhooks:manage` / `payments:send` / `treasury:approve`
  are the SHARED scope vocabulary: `KeyScope` is `ApiKeyPermission | (string &
  {})`, `addKey({scopes})` writes exactly these, and scanner-web's ledger-key
  auth checks them. They belong to the thing that replaced D1, not to D1. The
  names are now historical rather than descriptive; they are kept as they are
  because renaming them would be a second, unrelated break.
- **`buildApiKeyAuthHeaders`** is unaffected. It signs the `X-Varnir-*` headers
  for every REST call this SDK makes, whoever signs them — the identity's own
  onboarding key, or an off-ledger ledger key. It was never D1-specific.
- **`useApiKey` / `useOwnKey` / `VarnirClientOptions.apiKey`** are unaffected.
  They choose WHICH key signs REST; they never talked to the API-key store.
  Passing an off-ledger ledger key as `apiKey` is now the intended use, and
  their doc comments say so.

## 0.4.0

Lets a ledger key be issued with a lifetime. Activeledger 4.8.0 already
*enforces* `expire` on an authority — it is live on testnet and the network
build is past 40100, so an expired key is filtered out before any signature
check. What was missing was any way to SET one.

### Requires a current contract deployment

`Varnir.Keys` must carry the validation added alongside this release. Against
an older deployment `addKey({expire})` still writes the field — the old code
spreads the caller's payload straight onto the authority — so the engine will
enforce a value that nothing checked. In particular a zone-less instant would
get through, and that is not a cosmetic problem: see below.

### Added

- **`AddKeyOptions.expire`** — an absolute ISO 8601 instant, **with an explicit
  zone** (`Z` or `±HH:MM`). Refused if it is not future-dated, if it is on the
  owner key, or if it would leave the identity with no authority that lacks an
  expiry.

  The zone is mandatory for a real reason. `new Date("2027-01-01T00:00:00")`
  parses as the *reader's local time*, so two nodes in different timezones
  would lapse the same key at different instants and vote differently on one
  signature — a consensus split on a timer. The engine does not guard this, so
  the only place it can be caught is where the value is written.
- **`VarnirLedgerKey.expire` and `.isExpired`** on `listLedgerKeys()`.

### Breaking (type level)

`VarnirLedgerKey` gained `expire` and `isExpired` as **required** fields. Code
that constructs one — test fakes, mocks — stops compiling until it supplies
them. Reading a key is unaffected.

### Two conventions that now coexist, deliberately

`VarnirLedgerKey.isExpired` fails **OPEN**: an authority with no `expire` never
expires. `TransferProposal.isExpired` fails **CLOSED**: a proposal with no
`expiresAt` is already expired.

Both are right. A proposal guards a pre-authorised payment, and an undated one
is exactly the unbounded pre-auth the control exists to stop. A key guards its
own existence, and almost every authority on every network predates the field,
so failing closed would report every identity as locked out. They are separate
implementations on purpose — do not reconcile them.

### Scope — read this before relying on it

An expiry stops a key **signing ledger transactions**. It does not yet stop a
key authenticating the off-ledger REST surface: scanner-web's ledger-key header
auth does not read `expire`. Until that lands, a ledger key is not a complete
replacement for a D1 API key with a TTL.

## 0.3.0

Completes the transfer-proposal lifecycle. Until now a proposal could only
leave the pending set by being **executed** — there was no reject, no cancel
and no expiry.

### Requires a current contract deployment

`voidTransfer`, proposal expiry **and the per-asset `coSignOver` read** all
need a `Varnir.CryptoTransfer` that carries the `void` entry, stamps
`expiresAt`, and consults `AssetRule.coSignOver`. That has been live on testnet
since 2026-09-17. Against an older deployment `voidTransfer` will fail, and every proposal will
report `isExpired: true` — the contract treats a missing `expiresAt` as already
expired rather than as unbounded, so that it fails closed.

**The per-asset threshold does NOT fail closed, and this is the one to be
careful with.** An older contract ignores `AssetRule.coSignOver` and reads only
the top-level field. So following the advice below to prefer the per-asset
field, *and removing the top-level one*, against such a deployment leaves the
policy with no co-sign threshold at all — every amount passes straight through,
silently, with no error anywhere. Set both until you have confirmed the target
deployment reads the new field.

### Added

- **`voidTransfer(proposalId)`** — retires a pending proposal without
  executing it. Moves no money. Returns `{proposal, umid}`.

  Voiding takes **either** a treasury authority (stake >= 80, excluding
  read-only and off-ledger) **or** the key that raised the proposal — a
  broader rule than `confirmTransfer`, which the proposer can never satisfy.
  So a stake-0 proposer key can retract its own proposal, though it still
  cannot release one. The one exception is a proposal raised before the
  contract recorded `proposedBy` at all: with nothing to match against, the
  proposer route is unavailable and only a treasury key can void it.

  Voiding is deliberately **not** gated on expiry: an expired proposal is the
  one that most needs clearing, and refusing to void it would strand exactly
  the records this exists to retire.
- **`TransferProposal.expiresAt`** — the absolute ISO instant the proposal
  stops being confirmable, exactly as the contract stamped it. `null` only for
  a proposal raised before expiry existed.
- **`TransferProposal.isExpired`** — whether it is still actionable, computed
  the way the contract's own confirm branch computes it (missing, unparsable
  or past all read as expired), so a caller need not restate the rule.
- **`TransferProposal.voidedBy` / `.voidedAt`** — set once voided. A proposal
  is single-use, the same as `approvedBy`.
- **`AssetRule.coSignOver`** — a per-asset co-sign threshold, beside
  `perTxMax`.

### Changed

- **`SpendPolicy.coSignOver` is deprecated**, and retained only as a fallback.
  Thresholds are raw units, so one only means something next to the asset whose
  decimals it is denominated in: `'1000000'` is 1 TRX (6dp) *and*
  0.000000000001 ETH (18dp) at once. A single global threshold cannot be fixed,
  only relocated — comparing across assets needs a common denominator, which
  means value, which means a price oracle, and an oracle on a consensus path
  turns a price disagreement between nodes into a fork rather than a
  mispricing.

  Precedence is `!= null`, so a per-asset value always wins, including a
  per-asset `'-1'`. That is how a single asset can be exempted, which the
  global field alone could not express. The top-level field is unambiguous only
  for a single-asset policy; prefer the per-asset one.
- **`confirmTransfer`'s authority guard keys off role, not stake alone.** The
  previous `stake < 80` test passed a legacy read-only key, which still carries
  stake 9000, while the contract refuses it by role — so the SDK's guard was
  weaker than the scanner's. Both now share one definition.

### Breaking (type level)

`TransferProposal` gained `voidedBy`, `voidedAt`, `expiresAt` and `isExpired`
as **required** fields. Code that constructs the type — test fakes, mocks —
will not compile until it supplies them. Reading a proposal is unaffected.

## 0.2.0

First public release. Ships compiled `dist` as the entry point rather than
raw TypeScript, so a plain `node` consumer can resolve it.
