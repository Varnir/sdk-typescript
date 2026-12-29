/**
 * `confirmTransfer` used to have a silent-success bug: calling it with a key
 * that CANNOT confirm did not fail - it silently submitted an ordinary
 * transfer, which the contract held as a brand-new proposal (the co-sign
 * threshold in Varnir.CryptoTransfer's normal agent-policy path), and handed
 * back a umid indistinguishable from a real confirmation. Reproduced live on
 * testnet 2026-09-17: proposal `3ce3d016...` stayed unapproved while a
 * duplicate `55a450d1...` appeared beside it.
 *
 * These tests cover the two client-side guards added to close that, using
 * fakes only - no network access.
 *
 * IMPORTANT: every fixture below stores the identity's authority public key
 * in its UNTAGGED, on-wire form - `onWirePublicKey(...).publicKey` - not
 * `own.publicKeyHex` directly. `VarnirClient.generateKey()` defaults to
 * falcon-512, whose `publicKeyHex` is the SDK's own tagged
 * `falcon-512:<base64>` string; the real ledger only ever stores the
 * untagged base64 half in `meta.authorities[].public`, and hashes that same
 * untagged value. A fixture that (wrongly) used the tagged form on both
 * sides would still coincidentally pass - proving nothing about the guard.
 * See the first live regression of exactly this: a real stake-80 verifier
 * key was refused as "not attached to this identity" because the guard
 * compared the tagged form against the ledger's untagged one.
 */
import {sha256} from '@noble/hashes/sha256';
import {bytesToHex, utf8ToBytes} from '@noble/hashes/utils';

import {VarnirClient} from '../src/varnir-client';
import {VarnirError} from '../src/errors';
import {onWirePublicKey} from '../src/pq-keys';

let failed = 0;
function check(behaviour: string, ok: boolean, detail?: string) {
  if (ok) console.log(`✔️  PASS  ${behaviour}`);
  else {
    failed++;
    console.error(`❌ FAIL  ${behaviour}${detail ? ` - ${detail}` : ''}`);
  }
}

/** Matches `VarnirClient.keyHashHex`'s own fallback: sha256(utf8(public)) hex, over the UNTAGGED on-wire public key - what the contract actually hashes. */
function hashOf(onWirePublicKeyValue: string): string {
  return bytesToHex(sha256(utf8ToBytes(onWirePublicKeyValue)));
}

const RECIPIENT = 'r'.repeat(64);
const PROPOSAL_ID = 'b'.repeat(64);
/** Well inside the contract's 24h proposal lifetime - these fixtures are exercising the stake/self-confirm guards, not the (separately-tested) expiry guard. */
const FUTURE_EXPIRY = new Date(Date.now() + 60 * 60 * 1000).toISOString();

/**
 * Wires a fetch fake serving: this identity's meta (`:stream`) and state
 * docs (for `listLedgerKeys`), the proposal doc (for `getTransferProposal`),
 * and captures anything posted with a `$tx` body (the confirming
 * transaction, if the guard lets one through).
 */
function stub(identity: string, meta: unknown, proposalDoc: unknown): {sent: any[]; restore: () => void} {
  const sent: any[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: {body?: string}) => {
    const url = String(input);
    if (init?.body !== undefined) {
      sent.push(JSON.parse(String(init.body)));
      return new Response(JSON.stringify({$umid: 'umid-confirm', $summary: {total: 1, vote: 1, commit: 1}}), {
        status: 200,
        headers: {'content-type': 'application/json'},
      });
    }
    if (url.includes(`${identity}%3Astream`) || url.includes(`${identity}:stream`)) {
      return new Response(JSON.stringify(meta), {status: 200, headers: {'content-type': 'application/json'}});
    }
    if (url.includes(PROPOSAL_ID)) {
      return new Response(JSON.stringify(proposalDoc), {status: 200, headers: {'content-type': 'application/json'}});
    }
    if (url.includes(encodeURIComponent(identity)) || url.includes(identity)) {
      // getIdentityStream - this identity's own state doc. No restrictions
      // needed for these tests.
      return new Response(JSON.stringify({restrictions: {}}), {
        status: 200,
        headers: {'content-type': 'application/json'},
      });
    }
    return new Response(JSON.stringify({notFound: true}), {status: 200, headers: {'content-type': 'application/json'}});
  }) as unknown as typeof globalThis.fetch;
  return {
    sent,
    restore: () => {
      globalThis.fetch = original;
    },
  };
}

async function main() {
  // --- Case 1: a stake-0 key is refused with NOT_OWNER, before anything is sent. ---
  {
    const own = VarnirClient.generateKey();
    const ownWire = onWirePublicKey(own.publicKeyHex).publicKey;
    const identity = VarnirClient.computeIdentity(own.publicKeyHex);
    const client = new VarnirClient({
      network: 'testnet',
      identity,
      privateKeyHex: own.privateKeyHex,
      endpoints: {ledgerNodes: ['http://node.invalid'], gateways: ['http://g.invalid']},
    });
    const meta = {authorities: [{public: ownWire, type: 'falcon-512', stake: 0, label: null}]};
    const proposalDoc = {
      requiresTreasury: true,
      umid: 'u-1',
      request: {network: 'TRX-NILE', token: '#native', amount: '1000', to: RECIPIENT},
      approved: null,
      proposedBy: 'f'.repeat(64),
      expiresAt: FUTURE_EXPIRY,
    };
    const cap = stub(identity, meta, proposalDoc);
    let error: unknown;
    try {
      await client.confirmTransfer(PROPOSAL_ID, {
        wallet: {id: 'w'.repeat(64), address: '0xabc', chain: 'niles', symbol: 'TRX', keyMethod: 'standard'},
      });
    } catch (e) {
      error = e;
    } finally {
      cap.restore();
    }
    check(
      'a stake-0 key is refused with NOT_OWNER',
      error instanceof VarnirError && error.code === 'NOT_OWNER',
      String(error),
    );
    check('and nothing was submitted to the ledger', cap.sent.length === 0, `${cap.sent.length} sent`);
  }

  // --- Case 1b: a legacy read-only key (stake 9000, no label) is refused
  // with NOT_OWNER despite 9000 >= 80 - the gap a bare stake comparison
  // would miss. The contract refuses a read-only/off-ledger key
  // unconditionally, by role, before the confirm branch is even reached, so
  // the guard must key off `role` (via `hasTreasuryAuthority`), not stake
  // alone. This is the exact case that would have shipped a Confirm button
  // the contract then rejected (the scanner's own
  // `canConfirmApproval` was fixed for the same reason). ---
  {
    const own = VarnirClient.generateKey();
    const ownWire = onWirePublicKey(own.publicKeyHex).publicKey;
    const identity = VarnirClient.computeIdentity(own.publicKeyHex);
    const client = new VarnirClient({
      network: 'testnet',
      identity,
      privateKeyHex: own.privateKeyHex,
      endpoints: {ledgerNodes: ['http://node.invalid'], gateways: ['http://g.invalid']},
    });
    const meta = {authorities: [{public: ownWire, type: 'falcon-512', stake: 9000, label: null}]};
    const proposalDoc = {
      requiresTreasury: true,
      umid: 'u-1b',
      request: {network: 'TRX-NILE', token: '#native', amount: '1000', to: RECIPIENT},
      approved: null,
      proposedBy: 'f'.repeat(64),
      expiresAt: FUTURE_EXPIRY,
    };
    const cap = stub(identity, meta, proposalDoc);
    let error: unknown;
    try {
      await client.confirmTransfer(PROPOSAL_ID, {
        wallet: {id: 'w'.repeat(64), address: '0xabc', chain: 'niles', symbol: 'TRX', keyMethod: 'standard'},
      });
    } catch (e) {
      error = e;
    } finally {
      cap.restore();
    }
    check(
      'a legacy read-only key (stake 9000) is refused with NOT_OWNER despite 9000 >= 80',
      error instanceof VarnirError && error.code === 'NOT_OWNER',
      String(error),
    );
    check(
      "the message says it's a role refusal, not a stake one",
      error instanceof Error && error.message.includes("role 'readonly'"),
      String(error),
    );
    check('and nothing was submitted to the ledger', cap.sent.length === 0, `${cap.sent.length} sent`);
  }

  // --- Case 2: a stake-80 TAGGED post-quantum key confirming a DIFFERENT
  // key's proposal still succeeds - this is the case that was broken:
  // `this.publicKeyHex` (tagged) never matched `listLedgerKeys()`'s untagged
  // `publicKey`, so the "insufficient authority" check refused every PQ key,
  // including a real, correctly-authorised one. ---
  {
    const own = VarnirClient.generateKey();
    const ownWire = onWirePublicKey(own.publicKeyHex).publicKey;
    const identity = VarnirClient.computeIdentity(own.publicKeyHex);
    check(
      'sanity: the client holds the TAGGED public key, distinct from the ledger\'s untagged one',
      own.publicKeyHex.startsWith('falcon-512:') && own.publicKeyHex !== ownWire,
      own.publicKeyHex,
    );
    const client = new VarnirClient({
      network: 'testnet',
      identity,
      privateKeyHex: own.privateKeyHex,
      endpoints: {ledgerNodes: ['http://node.invalid'], gateways: ['http://g.invalid']},
    });
    const meta = {authorities: [{public: ownWire, type: 'falcon-512', stake: 80, label: 'treasury'}]};
    const otherProposer = onWirePublicKey(VarnirClient.generateKey().publicKeyHex).publicKey;
    const proposalDoc = {
      requiresTreasury: true,
      umid: 'u-2',
      request: {network: 'TRX-NILE', token: '#native', amount: '1000', to: RECIPIENT},
      approved: null,
      // Raised by a different key - own key's hash is neither this nor absent.
      proposedBy: hashOf(otherProposer),
      expiresAt: FUTURE_EXPIRY,
    };
    check(
      'sanity: the test fixture is not accidentally self-confirming',
      hashOf(ownWire) !== proposalDoc.proposedBy,
    );
    const cap = stub(identity, meta, proposalDoc);
    let error: unknown;
    let umid = '';
    try {
      umid = (
        await client.confirmTransfer(PROPOSAL_ID, {
          wallet: {id: 'w'.repeat(64), address: '0xabc', chain: 'niles', symbol: 'TRX', keyMethod: 'standard'},
        })
      ).umid;
    } catch (e) {
      error = e;
    } finally {
      cap.restore();
    }
    check(
      'the stake check finds the tagged key against the ledger\'s untagged authority',
      error === undefined,
      String(error),
    );
    check('it returns the ledger transaction id', umid === 'umid-confirm', umid);
    check('exactly one transaction was sent', cap.sent.length === 1, `${cap.sent.length} sent`);
  }

  // --- Case 3: a TAGGED post-quantum key confirming its OWN proposal is
  // refused with TREASURY_GATED - the self-confirm check must hash the same
  // untagged form the contract hashes, or it fails open (never fires) for
  // exactly the keys that need it most. ---
  {
    const own = VarnirClient.generateKey();
    const ownWire = onWirePublicKey(own.publicKeyHex).publicKey;
    const identity = VarnirClient.computeIdentity(own.publicKeyHex);
    check(
      'sanity: hashing the tagged form would NOT have matched - this test would catch that regression',
      hashOf(own.publicKeyHex) !== hashOf(ownWire),
    );
    const client = new VarnirClient({
      network: 'testnet',
      identity,
      privateKeyHex: own.privateKeyHex,
      endpoints: {ledgerNodes: ['http://node.invalid'], gateways: ['http://g.invalid']},
    });
    // Stake 80 so the insufficient-authority check passes and the
    // self-confirmation check is the one actually exercised.
    const meta = {authorities: [{public: ownWire, type: 'falcon-512', stake: 80, label: 'treasury'}]};
    const proposalDoc = {
      requiresTreasury: true,
      umid: 'u-3',
      request: {network: 'TRX-NILE', token: '#native', amount: '1000', to: RECIPIENT},
      approved: null,
      proposedBy: hashOf(ownWire),
      expiresAt: FUTURE_EXPIRY,
    };
    const cap = stub(identity, meta, proposalDoc);
    let error: unknown;
    try {
      await client.confirmTransfer(PROPOSAL_ID, {
        wallet: {id: 'w'.repeat(64), address: '0xabc', chain: 'niles', symbol: 'TRX', keyMethod: 'standard'},
      });
    } catch (e) {
      error = e;
    } finally {
      cap.restore();
    }
    check(
      'a self-confirmation is refused with TREASURY_GATED',
      error instanceof VarnirError && error.code === 'TREASURY_GATED',
      String(error),
    );
    check('and nothing was submitted to the ledger', cap.sent.length === 0, `${cap.sent.length} sent`);
  }

  // --- Case 4: a proposal past its own `expiresAt` is refused with EXPIRED,
  // client-side, before anything is submitted - the same courtesy the stake
  // guard already provides, catching what would otherwise be the contract's
  // own "Proposal Expired" rejection. ---
  {
    const own = VarnirClient.generateKey();
    const ownWire = onWirePublicKey(own.publicKeyHex).publicKey;
    const identity = VarnirClient.computeIdentity(own.publicKeyHex);
    const client = new VarnirClient({
      network: 'testnet',
      identity,
      privateKeyHex: own.privateKeyHex,
      endpoints: {ledgerNodes: ['http://node.invalid'], gateways: ['http://g.invalid']},
    });
    // Stake 80 so, were the expiry check not there (or wrongly ordered), the
    // stake/self-confirm checks would let this straight through.
    const meta = {authorities: [{public: ownWire, type: 'falcon-512', stake: 80, label: 'treasury'}]};
    const proposalDoc = {
      requiresTreasury: true,
      umid: 'u-4',
      request: {network: 'TRX-NILE', token: '#native', amount: '1000', to: RECIPIENT},
      approved: null,
      proposedBy: 'f'.repeat(64),
      expiresAt: new Date(Date.now() - 60_000).toISOString(),
    };
    const cap = stub(identity, meta, proposalDoc);
    let error: unknown;
    try {
      await client.confirmTransfer(PROPOSAL_ID, {
        wallet: {id: 'w'.repeat(64), address: '0xabc', chain: 'niles', symbol: 'TRX', keyMethod: 'standard'},
      });
    } catch (e) {
      error = e;
    } finally {
      cap.restore();
    }
    check('an expired proposal is refused with EXPIRED', error instanceof VarnirError && error.code === 'EXPIRED', String(error));
    check('and nothing was submitted to the ledger', cap.sent.length === 0, `${cap.sent.length} sent`);
  }

  // --- Case 5: a proposal with NO `expiresAt` at all reads as expired too -
  // fail-closed, matching the contract, not "unknown" and not "never
  // expires". ---
  {
    const own = VarnirClient.generateKey();
    const ownWire = onWirePublicKey(own.publicKeyHex).publicKey;
    const identity = VarnirClient.computeIdentity(own.publicKeyHex);
    const client = new VarnirClient({
      network: 'testnet',
      identity,
      privateKeyHex: own.privateKeyHex,
      endpoints: {ledgerNodes: ['http://node.invalid'], gateways: ['http://g.invalid']},
    });
    const meta = {authorities: [{public: ownWire, type: 'falcon-512', stake: 80, label: 'treasury'}]};
    const proposalDoc = {
      requiresTreasury: true,
      umid: 'u-5',
      request: {network: 'TRX-NILE', token: '#native', amount: '1000', to: RECIPIENT},
      approved: null,
      proposedBy: 'f'.repeat(64),
      // No expiresAt at all - a pre-expiry-feature proposal.
    };
    const cap = stub(identity, meta, proposalDoc);
    let error: unknown;
    try {
      await client.confirmTransfer(PROPOSAL_ID, {
        wallet: {id: 'w'.repeat(64), address: '0xabc', chain: 'niles', symbol: 'TRX', keyMethod: 'standard'},
      });
    } catch (e) {
      error = e;
    } finally {
      cap.restore();
    }
    check(
      'a proposal with no expiresAt reads as expired (fail-closed) and is refused with EXPIRED',
      error instanceof VarnirError && error.code === 'EXPIRED',
      String(error),
    );
    check('and nothing was submitted to the ledger', cap.sent.length === 0, `${cap.sent.length} sent`);
  }

  // --- Case 6: a held ON-LEDGER transfer names its stored recipient on $o.to.
  // The contract credits that stream, and only a stream the transaction names
  // is loaded for writing; without it the confirm failed in commit (engine
  // 1301, reproduced live on testnet). Wallet and address are NOT sent - the
  // contract restores them from the proposal. ---
  // --- Case 7: a transfer proposal raised before the ledger stored a
  // recipient is refused client-side, with the contract's own message. ---
  for (const legacy of [false, true]) {
    const own = VarnirClient.generateKey();
    const ownWire = onWirePublicKey(own.publicKeyHex).publicKey;
    const identity = VarnirClient.computeIdentity(own.publicKeyHex);
    const client = new VarnirClient({
      network: 'testnet',
      identity,
      privateKeyHex: own.privateKeyHex,
      endpoints: {ledgerNodes: ['http://node.invalid'], gateways: ['http://g.invalid']},
    });
    const meta = {authorities: [{public: ownWire, type: 'falcon-512', stake: 80, label: 'treasury'}]};
    const proposalDoc = {
      requiresTreasury: true,
      umid: 'u-6',
      entry: 'transfer',
      request: {$stream: identity, network: 'TRX-NILE', token: '#native', amount: '1000'},
      ...(legacy ? {} : {recipient: {stream: RECIPIENT, wallet: 'w'.repeat(64), toAddress: 'TAbc'}}),
      approved: null,
      proposedBy: 'f'.repeat(64),
      expiresAt: FUTURE_EXPIRY,
    };
    const cap = stub(identity, meta, proposalDoc);
    let error: unknown;
    try {
      await client.confirmTransfer(PROPOSAL_ID, {
        wallet: {id: 'w'.repeat(64), address: '0xabc', chain: 'niles', symbol: 'TRX', keyMethod: 'standard'},
      });
    } catch (e) {
      error = e;
    } finally {
      cap.restore();
    }
    if (legacy) {
      check(
        'a transfer proposal with no stored recipient is refused: void and resubmit',
        error instanceof VarnirError &&
          error.code === 'VALIDATION' &&
          /proposal predates recipient storage; void and resubmit/.test(error.message),
        String(error),
      );
      check('and nothing was submitted to the ledger', cap.sent.length === 0, `${cap.sent.length} sent`);
    } else {
      check('a held transfer confirm is submitted', error === undefined && cap.sent.length === 1, String(error));
      check(
        'naming exactly the stored recipient stream on $o.to, and nothing else',
        JSON.stringify(cap.sent[0]?.$tx?.$o) ===
          JSON.stringify({approved: {$stream: PROPOSAL_ID}, to: {$stream: RECIPIENT}}),
        JSON.stringify(cap.sent[0]?.$tx?.$o),
      );
    }
  }

  // --- Case 8 (R2, tag-free tenancy fees): a proposal holding its tenancy fee
  // in escrow names that shard on $o.tenant, which the confirm pays it to (the
  // ledger refuses a confirm that does not). A fee already paid or refunded,
  // a malformed shard, or none at all: $o.tenant is not sent. ---
  const SHARD = '5'.repeat(64);
  for (const [name, tenantFee, named] of [
    ['held', {state: 'held', shard: SHARD, tenantId: 'a'.repeat(64), fee: '12', asset: 'TRX-NILE:#native'}, true],
    ['paid', {state: 'paid', shard: SHARD}, false],
    ['refunded', {state: 'refunded', shard: SHARD}, false],
    ['held with a malformed shard', {state: 'held', shard: 'not-a-stream'}, false],
    ['none', undefined, false],
  ] as const) {
    const own = VarnirClient.generateKey();
    const ownWire = onWirePublicKey(own.publicKeyHex).publicKey;
    const identity = VarnirClient.computeIdentity(own.publicKeyHex);
    const client = new VarnirClient({
      network: 'testnet',
      identity,
      privateKeyHex: own.privateKeyHex,
      endpoints: {ledgerNodes: ['http://node.invalid'], gateways: ['http://g.invalid']},
    });
    const meta = {authorities: [{public: ownWire, type: 'falcon-512', stake: 80, label: 'treasury'}]};
    const proposalDoc = {
      requiresTreasury: true,
      umid: 'u-8',
      entry: 'transfer',
      request: {$stream: identity, network: 'TRX-NILE', token: '#native', amount: '1000'},
      recipient: {stream: RECIPIENT},
      approved: null,
      proposedBy: 'f'.repeat(64),
      expiresAt: FUTURE_EXPIRY,
      ...(tenantFee ? {tenantFee} : {}),
    };
    const cap = stub(identity, meta, proposalDoc);
    let error: unknown;
    try {
      const proposal = await client.getTransferProposal(PROPOSAL_ID);
      if (name === 'held') {
        check('the escrowed tenancy fee is read onto the proposal', JSON.stringify(proposal?.tenantFee) === JSON.stringify(tenantFee), JSON.stringify(proposal?.tenantFee));
      }
      await client.confirmTransfer(PROPOSAL_ID);
    } catch (e) {
      error = e;
    } finally {
      cap.restore();
    }
    const expected = {approved: {$stream: PROPOSAL_ID}, to: {$stream: RECIPIENT}, ...(named ? {tenant: {$stream: SHARD}} : {})};
    check(
      `escrow ${name}: the confirm ${named ? 'names the escrow shard on $o.tenant' : 'names no $o.tenant'}`,
      error === undefined && JSON.stringify(cap.sent[0]?.$tx?.$o) === JSON.stringify(expected),
      `${String(error)} ${JSON.stringify(cap.sent[0]?.$tx?.$o)}`,
    );
  }

  if (failed) {
    console.error(`\n${failed} check(s) failed`);
    process.exit(1);
  }
  console.log('\nAll confirm-transfer-guard checks passed');
}

main();
