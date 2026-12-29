/**
 * `voidTransfer` retires a held treasury proposal without executing it -
 * Varnir.CryptoTransfer's `voteVoid`/`commitVoid` (`$entry: "void"`, named on
 * `$o.proposal`, deliberately NOT `$o.approved` - see the contract's own
 * comment on why a void must stay out of the slot the confirm machinery
 * reads).
 *
 * These tests cover the client-side guards `voidTransfer` runs BEFORE
 * submitting anything, mirroring `confirm-transfer-guard.test.ts`: who may
 * void (the proposer, or any key that could have confirmed - stake >= 80,
 * excluding read-only/off-ledger), and refusing an already-terminal
 * proposal (confirmed or voided). Fakes only - no network access.
 *
 * IMPORTANT: every fixture below stores the identity's authority public key
 * in its UNTAGGED, on-wire form - `onWirePublicKey(...).publicKey` - not
 * `own.publicKeyHex` directly, for the exact reason
 * confirm-transfer-guard.test.ts's own top comment documents: a fixture that
 * (wrongly) hashed/compared the TAGGED form on both sides would still
 * coincidentally pass, proving nothing about the guard. Case "proposer" below
 * asserts the tagged and untagged forms actually differ, so a regression
 * back to the tagged form would be caught here too.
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
const PROPOSAL_ID = 'c'.repeat(64);
/** Well inside the contract's 24h proposal lifetime - these fixtures exercise the authority/terminal-state guards, not expiry. */
const FUTURE_EXPIRY = new Date(Date.now() + 60 * 60 * 1000).toISOString();

/**
 * Wires a fetch fake serving: this identity's meta (`:stream`, for
 * `listLedgerKeys`) and state docs (`getIdentityStream`), the proposal doc
 * (for `getTransferProposal`), and captures anything POSTed with a `$tx`
 * body (the void transaction, if the guard lets one through).
 */
function stub(identity: string, meta: unknown, proposalDoc: unknown): {sent: any[]; restore: () => void} {
  const sent: any[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: {body?: string}) => {
    const url = String(input);
    if (init?.body !== undefined) {
      sent.push(JSON.parse(String(init.body)));
      return new Response(JSON.stringify({$umid: 'umid-void', $summary: {total: 1, vote: 1, commit: 1}}), {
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

function makeClient(): {client: VarnirClient; identity: string; ownWire: string; publicKeyHex: string} {
  const own = VarnirClient.generateKey();
  const ownWire = onWirePublicKey(own.publicKeyHex).publicKey;
  const identity = VarnirClient.computeIdentity(own.publicKeyHex);
  const client = new VarnirClient({
    network: 'testnet',
    identity,
    privateKeyHex: own.privateKeyHex,
    endpoints: {ledgerNodes: ['http://node.invalid'], gateways: ['http://g.invalid']},
  });
  return {client, identity, ownWire, publicKeyHex: own.publicKeyHex};
}

function baseProposal(overrides: Record<string, unknown> = {}) {
  return {
    requiresTreasury: true,
    umid: 'u-void',
    request: {network: 'TRX-NILE', token: '#native', amount: '1000', to: RECIPIENT},
    approved: null,
    expiresAt: FUTURE_EXPIRY,
    ...overrides,
  };
}

async function main() {
  // --- Case 1: a key with no authority at all - not the proposer, not
  // stake >= 80 - is refused with NOT_OWNER, before anything is sent. ---
  {
    const {client, identity, ownWire} = makeClient();
    const meta = {authorities: [{public: ownWire, type: 'falcon-512', stake: 0, label: null}]};
    const proposalDoc = baseProposal({proposedBy: 'f'.repeat(64)});
    const cap = stub(identity, meta, proposalDoc);
    let error: unknown;
    try {
      await client.voidTransfer(PROPOSAL_ID);
    } catch (e) {
      error = e;
    } finally {
      cap.restore();
    }
    check('a stake-0, non-proposer key is refused with NOT_OWNER', error instanceof VarnirError && error.code === 'NOT_OWNER', String(error));
    check('and nothing was submitted to the ledger', cap.sent.length === 0, `${cap.sent.length} sent`);
  }

  // --- Case 2: a legacy read-only key (stake 9000, no label) is refused
  // even though 9000 >= 80 - this is the case a bare stake comparison would
  // get wrong. The contract refuses ANY read-only/off-ledger key up front,
  // unconditionally, regardless of stake, so the guard must key off role
  // (readonly/offledger), not stake alone. ---
  {
    const {client, identity, ownWire} = makeClient();
    const meta = {authorities: [{public: ownWire, type: 'falcon-512', stake: 9000, label: null}]};
    const proposalDoc = baseProposal({proposedBy: 'f'.repeat(64)});
    const cap = stub(identity, meta, proposalDoc);
    let error: unknown;
    try {
      await client.voidTransfer(PROPOSAL_ID);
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
    check('and nothing was submitted to the ledger', cap.sent.length === 0, `${cap.sent.length} sent`);
  }

  // --- Case 3: an off-ledger key is refused with NOT_OWNER. ---
  {
    const {client, identity, ownWire} = makeClient();
    const meta = {authorities: [{public: ownWire, type: 'falcon-512', stake: 0, label: 'offledger'}]};
    const proposalDoc = baseProposal({proposedBy: 'f'.repeat(64)});
    const cap = stub(identity, meta, proposalDoc);
    let error: unknown;
    try {
      await client.voidTransfer(PROPOSAL_ID);
    } catch (e) {
      error = e;
    } finally {
      cap.restore();
    }
    check('an off-ledger key is refused with NOT_OWNER', error instanceof VarnirError && error.code === 'NOT_OWNER', String(error));
    check('and nothing was submitted to the ledger', cap.sent.length === 0, `${cap.sent.length} sent`);
  }

  // --- Case 4: the key that RAISED the proposal may void its own proposal,
  // even at stake 0 - retracting your own request needs no second party.
  // Uses a TAGGED post-quantum key: the regression this guards against is
  // hashing/comparing `this.publicKeyHex` (tagged) instead of the untagged
  // on-wire form, which would silently never match `proposedBy`. ---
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
    const meta = {authorities: [{public: ownWire, type: 'falcon-512', stake: 0, label: null}]};
    const proposalDoc = baseProposal({proposedBy: hashOf(ownWire)});
    const cap = stub(identity, meta, proposalDoc);
    let error: unknown;
    let result: {proposal: string; umid: string} | undefined;
    try {
      result = await client.voidTransfer(PROPOSAL_ID);
    } catch (e) {
      error = e;
    } finally {
      cap.restore();
    }
    check('the proposer may void their own proposal', error === undefined, String(error));
    check('it returns the ledger transaction id', result?.umid === 'umid-void', JSON.stringify(result));
    check('it names the voided proposal', result?.proposal === PROPOSAL_ID, JSON.stringify(result));
    check('exactly one transaction was sent', cap.sent.length === 1, `${cap.sent.length} sent`);
  }

  // --- Case 5: a stake-80 treasury/dual key that did NOT raise the proposal
  // may still void it - "any key that could have confirmed it". ---
  {
    const {client, identity, ownWire} = makeClient();
    const meta = {authorities: [{public: ownWire, type: 'falcon-512', stake: 80, label: 'treasury'}]};
    const proposalDoc = baseProposal({proposedBy: 'f'.repeat(64)});
    const cap = stub(identity, meta, proposalDoc);
    let error: unknown;
    let result: {proposal: string; umid: string} | undefined;
    try {
      result = await client.voidTransfer(PROPOSAL_ID);
    } catch (e) {
      error = e;
    } finally {
      cap.restore();
    }
    check('a stake-80 treasury key may void a proposal it did not raise', error === undefined, String(error));
    check('it returns the ledger transaction id', result?.umid === 'umid-void', JSON.stringify(result));
    check('exactly one transaction was sent', cap.sent.length === 1, `${cap.sent.length} sent`);
  }

  // --- Case 6: the stake-100 owner may void any proposal on its own
  // identity, without being the proposer. ---
  {
    const {client, identity, ownWire} = makeClient();
    const meta = {authorities: [{public: ownWire, type: 'falcon-512', stake: 100, label: null}]};
    const proposalDoc = baseProposal({proposedBy: 'f'.repeat(64)});
    const cap = stub(identity, meta, proposalDoc);
    let error: unknown;
    let result: {proposal: string; umid: string} | undefined;
    try {
      result = await client.voidTransfer(PROPOSAL_ID);
    } catch (e) {
      error = e;
    } finally {
      cap.restore();
    }
    check('the stake-100 owner may void the proposal', error === undefined, String(error));
    check('it returns the ledger transaction id', result?.umid === 'umid-void', JSON.stringify(result));
    check('exactly one transaction was sent', cap.sent.length === 1, `${cap.sent.length} sent`);
  }

  // --- Case 7: an already-confirmed proposal is refused with ALREADY_SETTLED. ---
  {
    const {client, identity, ownWire} = makeClient();
    const meta = {authorities: [{public: ownWire, type: 'falcon-512', stake: 100, label: null}]};
    const proposalDoc = baseProposal({proposedBy: 'f'.repeat(64), approved: 'umid-confirmed', approvedAt: '2026-01-01T00:00:00.000Z'});
    const cap = stub(identity, meta, proposalDoc);
    let error: unknown;
    try {
      await client.voidTransfer(PROPOSAL_ID);
    } catch (e) {
      error = e;
    } finally {
      cap.restore();
    }
    check(
      'an already-confirmed proposal is refused with ALREADY_SETTLED',
      error instanceof VarnirError && error.code === 'ALREADY_SETTLED',
      String(error),
    );
    check('and nothing was submitted to the ledger', cap.sent.length === 0, `${cap.sent.length} sent`);
  }

  // --- Case 8: an already-voided proposal is refused with ALREADY_SETTLED -
  // voiding is single-use, the same as confirming. ---
  {
    const {client, identity, ownWire} = makeClient();
    const meta = {authorities: [{public: ownWire, type: 'falcon-512', stake: 100, label: null}]};
    const proposalDoc = baseProposal({
      proposedBy: 'f'.repeat(64),
      voided: 'umid-voided-already',
      voidedAt: '2026-01-01T00:00:00.000Z',
    });
    const cap = stub(identity, meta, proposalDoc);
    let error: unknown;
    try {
      await client.voidTransfer(PROPOSAL_ID);
    } catch (e) {
      error = e;
    } finally {
      cap.restore();
    }
    check(
      'an already-voided proposal is refused with ALREADY_SETTLED',
      error instanceof VarnirError && error.code === 'ALREADY_SETTLED',
      String(error),
    );
    check('and nothing was submitted to the ledger', cap.sent.length === 0, `${cap.sent.length} sent`);
  }

  if (failed) {
    console.error(`\n${failed} check(s) failed`);
    process.exit(1);
  }
  console.log('\nAll void-transfer-guard checks passed');
}

main();
