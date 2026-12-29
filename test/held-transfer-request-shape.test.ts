/**
 * The exact transactions confirmTransfer and voidTransfer SUBMIT once their
 * guards pass - the other half of confirm-transfer-guard.test.ts and
 * void-transfer-guard.test.ts, which cover who may act and mostly assert
 * that nothing was sent.
 *
 * What is pinned here, and why it matters on the ledger:
 *  - confirm of an L1 withdrawal proposal names ONLY $o.approved. A stray
 *    $o.to would make the contract load (and write) a stream the proposal
 *    never named.
 *  - confirm echoes the stored request on $i.owner and uses $entry 'sign';
 *    the chain for the returned wallet comes from the stored network when the
 *    caller passes none.
 *  - void names the proposal on $o.proposal, NEVER $o.approved (the slot the
 *    confirm machinery reads), and carries no amount/network/token/to.
 *  - both are time-bound ($expire inside the ledger TTL) and signed by this
 *    identity's key over the final $tx, including $o.to - so a recipient
 *    added after signing would fail verification.
 *
 * Plain assertions run by tsx, same shape as the guard tests. No network.
 */
import {VarnirClient} from '../src/varnir-client';
import {contractRef, VARNIR_NETWORKS} from '../src/networks';
import {onWirePublicKey, verifyPayload} from '../src/pq-keys';

let failed = 0;
function check(behaviour: string, ok: boolean, detail?: string) {
  if (ok) console.log(`✔️  PASS  ${behaviour}`);
  else {
    failed++;
    console.error(`❌ FAIL  ${behaviour}${detail ? ` - ${detail}` : ''}`);
  }
}

const PROPOSAL_ID = 'c'.repeat(64);
const RECIPIENT_STREAM = 'r'.repeat(64);
const L1_TO = 'TQn9Y2khEsLJW1ChVWFMSMeRDow5KcbLSE';
const FUTURE_EXPIRY = new Date(Date.now() + 60 * 60 * 1000).toISOString();
const TTL_MS = 3 * 60 * 1000;
const CRYPTO_TRANSFER = contractRef(VARNIR_NETWORKS.testnet.contracts.cryptoTransfer);

type Captured = {sent: any[]; walletListReads: number; restore: () => void};

/**
 * Serves this identity's meta (`:stream`), its state doc, the proposal doc,
 * and its wallet list; captures every POSTed transaction.
 */
function stub(identity: string, meta: unknown, proposalDoc: unknown, wallets: unknown[] = []): Captured {
  const cap: Captured = {sent: [], walletListReads: 0, restore: () => {}};
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: {body?: string}) => {
    const url = String(input);
    const json = (body: unknown) =>
      new Response(JSON.stringify(body), {status: 200, headers: {'content-type': 'application/json'}});
    if (init?.body !== undefined) {
      cap.sent.push(JSON.parse(String(init.body)));
      return json({$umid: 'umid-sent', $summary: {total: 1, vote: 1, commit: 1}});
    }
    if (url.includes('/wallets')) {
      cap.walletListReads++;
      return json(wallets);
    }
    if (url.includes(`${identity}%3Astream`) || url.includes(`${identity}:stream`)) return json(meta);
    if (url.includes(PROPOSAL_ID)) return json(proposalDoc);
    if (url.includes(identity)) return json({restrictions: {}});
    return json({notFound: true});
  }) as unknown as typeof globalThis.fetch;
  cap.restore = () => {
    globalThis.fetch = original;
  };
  return cap;
}

function makeClient(stake: number, label: string | null) {
  const own = VarnirClient.generateKey();
  const ownWire = onWirePublicKey(own.publicKeyHex).publicKey;
  const identity = VarnirClient.computeIdentity(own.publicKeyHex);
  const client = new VarnirClient({
    network: 'testnet',
    identity,
    privateKeyHex: own.privateKeyHex,
    endpoints: {ledgerNodes: ['http://node.invalid'], gateways: ['http://g.invalid']},
  });
  const meta = {authorities: [{public: ownWire, type: 'falcon-512', stake, label}]};
  return {client, identity, publicKeyHex: own.publicKeyHex, meta};
}

function l1Proposal() {
  return {
    requiresTreasury: true,
    umid: 'u-l1',
    entry: 'sign',
    request: {network: 'TRX-NILE', token: '#native', amount: '1000', to: L1_TO},
    approved: null,
    proposedBy: 'f'.repeat(64),
    expiresAt: FUTURE_EXPIRY,
  };
}

function expireInsideTtl(tx: any, before: number, after: number): boolean {
  const expire = tx?.$tx?.$expire;
  return typeof expire === 'number' && expire >= before + TTL_MS && expire <= after + TTL_MS;
}

async function main() {
  // --- Confirm of an L1 withdrawal proposal. ---
  {
    const {client, identity, publicKeyHex, meta} = makeClient(80, 'treasury');
    const cap = stub(identity, meta, l1Proposal());
    const before = Date.now();
    let error: unknown;
    let result: Awaited<ReturnType<VarnirClient['confirmTransfer']>> | undefined;
    try {
      result = await client.confirmTransfer(PROPOSAL_ID, {
        wallet: {id: 'w'.repeat(64), address: '0xabc', chain: 'niles', symbol: 'TRX', keyMethod: 'standard'},
      });
    } catch (e) {
      error = e;
    } finally {
      cap.restore();
    }
    const after = Date.now();
    const tx = cap.sent[0];
    check('an L1 withdrawal confirm is submitted once', error === undefined && cap.sent.length === 1, String(error));
    check(
      'confirm (L1): $o names only the approved proposal - no $o.to for a withdrawal',
      JSON.stringify(tx?.$tx?.$o) === JSON.stringify({approved: {$stream: PROPOSAL_ID}}),
      JSON.stringify(tx?.$tx?.$o),
    );
    check("confirm (L1): $entry is 'sign'", tx?.$tx?.$entry === 'sign', String(tx?.$tx?.$entry));
    check('confirm (L1): targets the CryptoTransfer contract', tx?.$tx?.$contract === CRYPTO_TRANSFER, String(tx?.$tx?.$contract));
    check('confirm (L1): $namespace is varnir', tx?.$tx?.$namespace === 'varnir', String(tx?.$tx?.$namespace));
    check(
      'confirm (L1): $i.owner echoes the stored request exactly',
      JSON.stringify(tx?.$tx?.$i) ===
        JSON.stringify({owner: {$stream: identity, network: 'TRX-NILE', token: '#native', amount: '1000', to: L1_TO}}),
      JSON.stringify(tx?.$tx?.$i),
    );
    check('confirm (L1): $r names no signing wallet (the gateway picks it)', JSON.stringify(tx?.$tx?.$r) === '{}', JSON.stringify(tx?.$tx?.$r));
    check('confirm (L1): $expire is stamped inside the ledger TTL', expireInsideTtl(tx, before, after), String(tx?.$tx?.$expire));
    check(
      'confirm (L1): signed by this identity only',
      JSON.stringify(Object.keys(tx?.$sigs ?? {})) === JSON.stringify([identity]),
      JSON.stringify(Object.keys(tx?.$sigs ?? {})),
    );
    check('confirm (L1): the signature verifies over the submitted $tx', verifyPayload(tx.$tx, tx.$sigs[identity], publicKeyHex));
    check('confirm (L1): returns the ledger umid', result?.umid === 'umid-sent', JSON.stringify(result));
  }

  // --- Confirm of a held ON-LEDGER transfer: $o.to is inside the signature. ---
  {
    const {client, identity, publicKeyHex, meta} = makeClient(100, 'owner');
    const proposal = {
      requiresTreasury: true,
      umid: 'u-l2',
      entry: 'transfer',
      request: {$stream: identity, network: 'TRX-NILE', token: '#native', amount: '1000'},
      recipient: {stream: RECIPIENT_STREAM, wallet: 'w'.repeat(64), toAddress: 'TAbc'},
      approved: null,
      proposedBy: 'f'.repeat(64),
      expiresAt: FUTURE_EXPIRY,
    };
    const cap = stub(identity, meta, proposal);
    try {
      await client.confirmTransfer(PROPOSAL_ID, {
        wallet: {id: 'w'.repeat(64), address: '0xabc', chain: 'niles', symbol: 'TRX', keyMethod: 'standard'},
      });
    } finally {
      cap.restore();
    }
    const tx = cap.sent[0];
    check('confirm (ledger): the signature verifies with $o.to in place', verifyPayload(tx.$tx, tx.$sigs[identity], publicKeyHex));
    const stripped = {...tx.$tx, $o: {approved: tx.$tx.$o.approved}};
    check(
      'confirm (ledger): the signature does NOT verify once $o.to is removed - the recipient is signed over',
      !verifyPayload(stripped, tx.$sigs[identity], publicKeyHex),
    );
    const swapped = {...tx.$tx, $o: {...tx.$tx.$o, to: {$stream: 'e'.repeat(64)}}};
    check(
      'confirm (ledger): the signature does NOT verify with a different recipient stream',
      !verifyPayload(swapped, tx.$sigs[identity], publicKeyHex),
    );
  }

  // --- Confirm without a wallet: the chain comes from the stored network,
  // and the first owned wallet on that chain is returned. ---
  {
    const {client, identity, meta} = makeClient(80, 'treasury');
    const wallets = [
      {id: 'sep-wallet', network: 'sepolia', symbol: 'ETH', address: '0xsep', key_method: 'standard'},
      {id: 'nile-wallet', network: 'niles', symbol: 'TRX', address: 'TNile', key_method: 'standard'},
    ];
    const cap = stub(identity, meta, l1Proposal(), wallets);
    let error: unknown;
    let result: Awaited<ReturnType<VarnirClient['confirmTransfer']>> | undefined;
    try {
      result = await client.confirmTransfer(PROPOSAL_ID);
    } catch (e) {
      error = e;
    } finally {
      cap.restore();
    }
    check('confirm without a wallet reads the wallet list', error === undefined && cap.walletListReads === 1, String(error));
    check(
      "confirm without a wallet returns this identity's wallet on the proposal's own chain",
      result?.wallet.id === 'nile-wallet' && result?.wallet.chain === 'niles',
      JSON.stringify(result?.wallet),
    );
  }

  // --- Confirm without a wallet when the identity owns none on that chain. ---
  {
    const {client, identity, meta} = makeClient(80, 'treasury');
    const cap = stub(identity, meta, l1Proposal(), [
      {id: 'sep-wallet', network: 'sepolia', symbol: 'ETH', address: '0xsep', key_method: 'standard'},
    ]);
    let error: unknown;
    try {
      await client.confirmTransfer(PROPOSAL_ID);
    } catch (e) {
      error = e;
    } finally {
      cap.restore();
    }
    check(
      'confirm is refused when the identity owns no wallet on the proposal chain',
      error instanceof Error && /owns no wallet on niles/.test(error.message),
      String(error),
    );
    check('and nothing was submitted to the ledger', cap.sent.length === 0, `${cap.sent.length} sent`);
  }

  // --- Confirm of an ON-LEDGER transfer by an identity that owns NO wallets:
  // it pays no L1 wallet, so it must not need one (the playground treasury). ---
  {
    const {client, identity, meta} = makeClient(80, 'treasury');
    const proposal = {
      requiresTreasury: true,
      umid: 'u-l2',
      entry: 'transfer',
      request: {$stream: identity, network: 'TRX-NILE', token: '#native', amount: '1000'},
      recipient: {stream: RECIPIENT_STREAM},
      approved: null,
      proposedBy: 'f'.repeat(64),
      expiresAt: FUTURE_EXPIRY,
    };
    const cap = stub(identity, meta, proposal, []);
    let error: unknown;
    let result: Awaited<ReturnType<VarnirClient['confirmTransfer']>> | undefined;
    try {
      result = await client.confirmTransfer(PROPOSAL_ID);
    } catch (e) {
      error = e;
    } finally {
      cap.restore();
    }
    const tx = cap.sent[0];
    check('confirm (ledger, no wallets): submitted once and succeeds', error === undefined && cap.sent.length === 1, String(error));
    check('confirm (ledger, no wallets): returns the ledger umid', result?.umid === 'umid-sent', JSON.stringify(result));
    check('confirm (ledger, no wallets): returns no wallet', result !== undefined && result.wallet === undefined, JSON.stringify(result));
    check('confirm (ledger, no wallets): never reads the wallet list', cap.walletListReads === 0, `${cap.walletListReads} reads`);
    check(
      'confirm (ledger, no wallets): $o names the proposal and its stored recipient',
      JSON.stringify(tx?.$tx?.$o) === JSON.stringify({approved: {$stream: PROPOSAL_ID}, to: {$stream: RECIPIENT_STREAM}}),
      JSON.stringify(tx?.$tx?.$o),
    );
  }

  // --- Void: the transaction submitted by the stake-100 owner. ---
  {
    const {client, identity, publicKeyHex, meta} = makeClient(100, 'owner');
    const cap = stub(identity, meta, l1Proposal());
    const before = Date.now();
    try {
      await client.voidTransfer(PROPOSAL_ID);
    } finally {
      cap.restore();
    }
    const after = Date.now();
    const tx = cap.sent[0];
    check('a void is submitted once', cap.sent.length === 1, `${cap.sent.length} sent`);
    check("void: $entry is 'void'", tx?.$tx?.$entry === 'void', String(tx?.$tx?.$entry));
    check(
      'void: names the proposal on $o.proposal and nothing else - never $o.approved or $o.to',
      JSON.stringify(tx?.$tx?.$o) === JSON.stringify({proposal: {$stream: PROPOSAL_ID}}),
      JSON.stringify(tx?.$tx?.$o),
    );
    check(
      'void: $i.owner carries only the identity stream - no amount, network, token or to',
      JSON.stringify(tx?.$tx?.$i) === JSON.stringify({owner: {$stream: identity}}),
      JSON.stringify(tx?.$tx?.$i),
    );
    check('void: targets the CryptoTransfer contract', tx?.$tx?.$contract === CRYPTO_TRANSFER, String(tx?.$tx?.$contract));
    check('void: $expire is stamped inside the ledger TTL', expireInsideTtl(tx, before, after), String(tx?.$tx?.$expire));
    check('void: the signature verifies over the submitted $tx', verifyPayload(tx.$tx, tx.$sigs[identity], publicKeyHex));
  }

  if (failed) {
    console.error(`\n${failed} check(s) failed`);
    process.exit(1);
  }
  console.log('\nAll held-transfer-request-shape checks passed');
}

main();
