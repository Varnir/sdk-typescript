/**
 * Approved exchange orders in the SDK (treasury trading design,
 * the treasury trading design, 5.14):
 * proposeOrder / approveOrder / voidOrderProposal / releaseOrderHold /
 * getOrderProposal / listPendingOrderApprovals / placeOrder, and `held` in
 * getBalances (an approved order's give is in its hold, not the balance, and
 * must not be reserved a second time).
 *
 * Fakes only - no network. Plain assertions run by tsx; exits non-zero on the
 * first failure.
 */
import {sha256} from '@noble/hashes/sha256';
import {bytesToHex, utf8ToBytes} from '@noble/hashes/utils';

import {VarnirClient} from '../src/varnir-client';
import {VarnirError} from '../src/errors';
import {onWirePublicKey} from '../src/pq-keys';
import {heldByPartition, orderNeedsApproval, orderProposalFromDoc} from '../src/order-proposals';

let failed = 0;
function check(behaviour: string, ok: boolean, detail?: string) {
  if (ok) console.log(`✔️  PASS  ${behaviour}`);
  else {
    failed++;
    console.error(`❌ FAIL  ${behaviour}${detail ? ` - ${detail}` : ''}`);
  }
}
async function rejects(p: Promise<unknown>, code: string, re?: RegExp): Promise<{ok: boolean; detail: string}> {
  try {
    await p;
    return {ok: false, detail: 'resolved'};
  } catch (e) {
    const ok = e instanceof VarnirError && e.code === code && (!re || re.test(e.message));
    return {ok, detail: e instanceof Error ? `${(e as VarnirError).code ?? ''} ${e.message}` : String(e)};
  }
}

const hashOf = (pub: string) => bytesToHex(sha256(utf8ToBytes(pub)));
const NOW = Date.now();
const HOUR = 3_600_000;
const PROPOSAL = 'p'.repeat(64);
const ORDER_HASH = 'o'.repeat(64);

interface Fake {
  meta?: unknown;
  state?: unknown;
  docs?: Record<string, unknown>;
  book?: unknown[];
  ledger?: (tx: any) => unknown;
  orderReply?: unknown;
}

function stub(identity: string, fake: Fake) {
  const sent: any[] = [];
  const posted: string[] = [];
  const original = globalThis.fetch;
  const json = (v: unknown) => new Response(JSON.stringify(v), {status: 200, headers: {'content-type': 'application/json'}});
  globalThis.fetch = (async (input: RequestInfo | URL, init?: {method?: string; body?: string}) => {
    const url = String(input);
    if (init?.body !== undefined && String(init.body).includes('$tx')) {
      const tx = JSON.parse(String(init.body));
      sent.push(tx);
      return json(fake.ledger ? fake.ledger(tx) : {$umid: 'umid-1', $summary: {commit: 1}});
    }
    if (url.endsWith('/order') && init?.body !== undefined) {
      posted.push(String(init.body));
      return json(fake.orderReply ?? {status: 'ok'});
    }
    if (url.endsWith('/orders')) return json(fake.book ?? []);
    for (const [id, doc] of Object.entries(fake.docs ?? {})) {
      if (url.endsWith(`/console/stream/${id}`)) return json(doc);
    }
    if (url.includes(`${identity}%3Astream`) || url.includes(`${identity}:stream`)) return json(fake.meta ?? {authorities: []});
    if (url.includes(identity)) return json(fake.state ?? {});
    return json({notFound: true});
  }) as unknown as typeof globalThis.fetch;
  return {sent, posted, restore: () => (globalThis.fetch = original)};
}

function makeClient() {
  const own = VarnirClient.generateKey();
  const ownWire = onWirePublicKey(own.publicKeyHex).publicKey;
  const identity = VarnirClient.computeIdentity(own.publicKeyHex);
  const client = new VarnirClient({
    network: 'testnet',
    identity,
    privateKeyHex: own.privateKeyHex,
    endpoints: {ledgerNodes: ['http://node.invalid'], gateways: ['http://g.invalid']},
  });
  return {client, identity, ownWire, ownHash: hashOf(ownWire)};
}
const meta = (ownWire: string, stake: number, label?: string, extra: Record<string, unknown> = {}) => ({
  authorities: [{public: ownWire, type: 'secp256k1', stake, ...(label ? {label} : {}), ...extra}],
});
const proposalDoc = (identity: string, overrides: Record<string, unknown> = {}) => ({
  kind: 'swap-order',
  identity,
  order: {
    maker: identity,
    give: {network: 'TRX-NILE', token: '#native', amount: '1000'},
    want: {network: 'SEP', token: '#native', amount: '5'},
    expire: NOW + 3 * HOUR,
    salt: 'aa',
  },
  sig: 'sig',
  orderHash: ORDER_HASH,
  proposedBy: 'someone-else',
  at: new Date(NOW).toISOString(),
  expiresAt: new Date(NOW + HOUR).toISOString(),
  confirmations: {},
  ...overrides,
});
const leg = (amount: string) => ({chain: 'niles' as const, amount});

async function main() {
  // ── pure helpers ──────────────────────────────────────────────────────
  const give = {network: 'TRX-NILE', token: '#native', amount: '1000'};
  check('treasury non-owner key over requiresTreasury needs approval', orderNeedsApproval({hasTreasury: true, requiresTreasury: '999'}, {stake: 0}, give));
  check('at the threshold it does not', !orderNeedsApproval({hasTreasury: true, requiresTreasury: '1000'}, {stake: 0}, give));
  check('"0" or a missing threshold means always', orderNeedsApproval({hasTreasury: true, requiresTreasury: '0'}, {stake: 0}, give) && orderNeedsApproval({hasTreasury: true}, {stake: 0}, give));
  check('"-1" per asset means never', !orderNeedsApproval({hasTreasury: true, requiresTreasury: {'TRX-NILE.#native': '-1'}}, {stake: 0}, give));
  check('the owner key never needs treasury approval', !orderNeedsApproval({hasTreasury: true, requiresTreasury: '0'}, {stake: 100}, give));
  check(
    "a key over its per-asset coSignOver needs approval, case-insensitively",
    orderNeedsApproval({}, {stake: 0, policy: {rules: {'trx-nile:#NATIVE': {coSignOver: '999'}}}}, give),
  );
  check('a per-asset "-1" overrides a top-level value', !orderNeedsApproval({}, {stake: 0, policy: {coSignOver: '1', rules: {'TRX-NILE:#native': {coSignOver: '-1'}}}}, give));
  check('the top-level coSignOver applies when the rule has none', orderNeedsApproval({}, {stake: 0, policy: {coSignOver: '1', rules: {}}}, give));

  const held = heldByPartition({orderHold: {a: {network: 'TRX-NILE', token: '#native', amount: '7'}, b: {network: 'TRX-NILE', amount: '3'}}});
  check('heldByPartition sums holds per partition', held.get('TRX-NILE:#native') === BigInt(10));
  check(
    'heldByPartition counts nothing on a recovered identity (no double count after recovery)',
    heldByPartition({recoveredTo: 'x'.repeat(64), orderHold: {a: {network: 'TRX-NILE', amount: '7'}}}).size === 0,
  );

  const id = 'i'.repeat(64);
  check('orderProposalFromDoc reads a swap-order proposal', orderProposalFromDoc(PROPOSAL, proposalDoc(id), NOW)?.isExpired === false);
  check('a transfer proposal is not an order proposal', orderProposalFromDoc(PROPOSAL, {requiresTreasury: true, request: {}}) === null);
  check('no expiresAt reads as expired', orderProposalFromDoc(PROPOSAL, proposalDoc(id, {expiresAt: undefined}), NOW)?.isExpired === true);
  check(
    'an expired order reads as expired inside the 24h window',
    orderProposalFromDoc(PROPOSAL, proposalDoc(id, {order: {...proposalDoc(id).order, expire: NOW - 1}}), NOW)?.isExpired === true,
  );

  // ── getBalances: held, and reserved not counted twice ─────────────────
  {
    const {client, identity} = makeClient();
    const heldOrder = {order: {maker: identity, give: {network: 'TRX-NILE', token: '#native', amount: '10000'}}, orderHash: 'h1', receivedAt: 1};
    const openOrder = {order: {maker: identity, give: {network: 'TRX-NILE', token: '#native', amount: '2000'}}, orderHash: 'h2', receivedAt: 2};
    const s = stub(identity, {
      state: {
        layer2: {'TRX-NILE': {'#native': {balance: '40000'}}},
        orderHold: {
          h1: {network: 'TRX-NILE', token: '#native', amount: '10000'},
          h3: {network: 'SEP', token: '#native', amount: '7'},
        },
      },
      book: [heldOrder, openOrder],
    });
    try {
      const balances = await client.getBalances();
      const trx = balances.find((b) => b.chain === 'niles' && b.token === null);
      check('getBalances reports held next to raw', trx?.held === '10000' && trx?.raw === '40000', JSON.stringify(trx));
      check('reserved counts only the unapproved order, not the held one', trx?.reserved === '2000' && trx?.available === '38000', JSON.stringify(trx));
      const sep = balances.find((b) => b.chain === 'sep' && b.token === null);
      check('an asset that is only held still appears, with raw 0', sep?.held === '7' && sep?.raw === '0', JSON.stringify(sep));
    } finally {
      s.restore();
    }
  }
  {
    const {client, identity} = makeClient();
    const s = stub(identity, {state: {recoveredTo: 'r'.repeat(64), layer2: {}, orderHold: {h1: {network: 'TRX-NILE', amount: '10000'}}}});
    try {
      const balances = await client.getBalances();
      check('a recovered identity reports no held funds', balances.every((b) => b.held === '0'), JSON.stringify(balances));
    } finally {
      s.restore();
    }
  }

  // ── createOrder's advisory guard ignores held orders ──────────────────
  {
    const {client, identity} = makeClient();
    const s = stub(identity, {
      state: {layer2: {'TRX-NILE': {'#native': {balance: '1500000'}}}, orderHold: {h1: {network: 'TRX-NILE', token: '#native', amount: '9000000'}}},
      book: [{order: {maker: identity, give: {network: 'TRX-NILE', token: '#native', amount: '9000000'}}, orderHash: 'h1', receivedAt: 1}],
    });
    try {
      const signed = await client.createOrder({give: leg('1.5'), want: {chain: 'sep', amount: '0.001'}, expireMs: NOW + HOUR});
      check("a held order does not reserve the balance it already left", !!signed.orderHash);
    } catch (e) {
      check('a held order does not reserve the balance it already left', false, String(e));
    } finally {
      s.restore();
    }
  }

  // ── proposeOrder ──────────────────────────────────────────────────────
  {
    const {client, identity} = makeClient();
    const s = stub(identity, {
      ledger: () => ({$umid: 'umid-p', $summary: {commit: 1}, $responses: [{proposal: PROPOSAL, orderHash: 'x', expiresAt: '2099-01-01T00:00:00.000Z'}]}),
    });
    try {
      const r = await client.proposeOrder({give: leg('1'), want: {chain: 'sep', amount: '0.001'}, expireMs: NOW + HOUR});
      const tx = s.sent[0]?.$tx;
      check('proposeOrder returns awaiting_approval with the proposal id', r.status === 'awaiting_approval' && r.proposal === PROPOSAL && r.umid === 'umid-p' && r.expiresAt === '2099-01-01T00:00:00.000Z');
      check(
        'proposeOrder sends $entry proposeOrder with the signed order on $i.maker',
        tx?.$entry === 'proposeOrder' && tx.$i.maker.$stream === identity && tx.$i.maker.sig === r.sig && JSON.stringify(tx.$i.maker.order) === JSON.stringify(r.order),
        JSON.stringify(tx),
      );
      check('proposeOrder posts nothing to the book', s.posted.length === 0);
    } finally {
      s.restore();
    }
  }

  // ── approveOrder ──────────────────────────────────────────────────────
  async function approveWith(stake: number, label: string | undefined, doc: (identity: string, ownHash: string) => unknown, extra: Record<string, unknown> = {}) {
    const {client, identity, ownWire, ownHash} = makeClient();
    const s = stub(identity, {meta: meta(ownWire, stake, label, extra), state: {}, docs: {[PROPOSAL]: doc(identity, ownHash)}});
    try {
      return {result: client.approveOrder(PROPOSAL), s, identity};
    } catch (e) {
      s.restore();
      throw e;
    }
  }
  {
    const {result, s, identity} = await approveWith(80, 'treasury', (i) => proposalDoc(i));
    try {
      const r = await result;
      const tx = s.sent[0]?.$tx;
      check(
        'approveOrder names the proposal on $o.proposal and sends no terms',
        r.orderHash === ORDER_HASH && tx?.$entry === 'approveOrder' && tx.$o.proposal.$stream === PROPOSAL && JSON.stringify(tx.$i) === JSON.stringify({maker: {$stream: identity}}),
        JSON.stringify(tx),
      );
      check('approveOrder signs with this one key', Object.keys(s.sent[0]?.$sigs ?? {}).length === 1);
    } finally {
      s.restore();
    }
  }
  const approveRefusals: Array<[string, number, string | undefined, (i: string, h: string) => unknown, string, RegExp?, Record<string, unknown>?]> = [
    ['an unknown proposal', 80, 'treasury', () => ({notFound: true}), 'NOT_FOUND'],
    ['an approved proposal', 80, 'treasury', (i) => proposalDoc(i, {approved: 'u', approvedBy: 'k'}), 'ALREADY_SETTLED'],
    ['a voided proposal', 80, 'treasury', (i) => proposalDoc(i, {voided: 'u', voidedBy: 'k'}), 'ALREADY_SETTLED'],
    ['an expired proposal', 80, 'treasury', (i) => proposalDoc(i, {expiresAt: new Date(NOW - 1).toISOString()}), 'EXPIRED'],
    ['an expired order', 80, 'treasury', (i) => proposalDoc(i, {order: {...proposalDoc(i).order, expire: NOW - 1}}), 'EXPIRED', /order itself/],
    ['its own proposal', 80, 'treasury', (i, h) => proposalDoc(i, {proposedBy: h}), 'TREASURY_GATED', /your own proposal/],
    ['a key below stake 80', 0, 'agent', (i) => proposalDoc(i), 'NOT_OWNER'],
    ['a read-only key at stake 9000', 9000, undefined, (i) => proposalDoc(i), 'NOT_OWNER'],
    ['an off-ledger key', 80, 'offledger', (i) => proposalDoc(i), 'NOT_OWNER'],
    ['an expired key', 80, 'treasury', (i) => proposalDoc(i), 'NOT_OWNER', /expired/, {expire: new Date(NOW - 1).toISOString()}],
  ];
  for (const [what, stake, label, doc, code, re, extra] of approveRefusals) {
    const {result, s} = await approveWith(stake, label, doc, extra);
    try {
      const r = await rejects(result, code, re);
      check(`approveOrder refuses ${what} before sending anything`, r.ok && s.sent.length === 0, r.detail);
    } finally {
      s.restore();
    }
  }

  // ── voidOrderProposal ─────────────────────────────────────────────────
  async function voidWith(stake: number, label: string | undefined, doc: (i: string, h: string) => unknown) {
    const {client, identity, ownWire, ownHash} = makeClient();
    const s = stub(identity, {meta: meta(ownWire, stake, label), state: {}, docs: {[PROPOSAL]: doc(identity, ownHash)}});
    return {result: client.voidOrderProposal(PROPOSAL), s};
  }
  {
    const {result, s} = await voidWith(0, 'agent', (i, h) => proposalDoc(i, {proposedBy: h, expiresAt: new Date(NOW - HOUR).toISOString()}));
    try {
      await result;
      const tx = s.sent[0]?.$tx;
      check('the proposer may void, even after expiry; $entry voidOrder on $o.proposal', tx?.$entry === 'voidOrder' && tx.$o.proposal.$stream === PROPOSAL, JSON.stringify(tx));
    } finally {
      s.restore();
    }
  }
  {
    const {result, s} = await voidWith(80, 'verifier', (i) => proposalDoc(i));
    try {
      await result;
      check('a stake-80 key may void another key\'s proposal', s.sent.length === 1);
    } finally {
      s.restore();
    }
  }
  for (const [what, stake, label, doc, code] of [
    ['another stake-0 key', 0, 'agent', (i: string) => proposalDoc(i), 'NOT_OWNER'],
    ['a read-only proposer', 0, 'read', (i: string, h: string) => proposalDoc(i, {proposedBy: h}), 'NOT_OWNER'],
    ['an approved proposal', 100, undefined, (i: string) => proposalDoc(i, {approved: 'u'}), 'ALREADY_SETTLED'],
  ] as const) {
    const {result, s} = await voidWith(stake, label, doc as any);
    try {
      const r = await rejects(result, code);
      check(`voidOrderProposal refuses ${what}`, r.ok && s.sent.length === 0, r.detail);
    } finally {
      s.restore();
    }
  }

  // ── releaseOrderHold ──────────────────────────────────────────────────
  {
    const {client, identity} = makeClient();
    const s = stub(identity, {});
    try {
      await client.releaseOrderHold(ORDER_HASH);
      await client.releaseOrderHold(ORDER_HASH, 'n'.repeat(64));
      const [mine, theirs] = s.sent.map((t) => t.$tx);
      check(
        'releaseOrderHold submits $entry release, this identity as submitter, the owner on $o.owner',
        mine?.$entry === 'release' && mine.$i.submitter.$stream === identity && mine.$o.owner.$stream === identity && mine.$o.owner.orderHash === ORDER_HASH && theirs?.$o.owner.$stream === 'n'.repeat(64),
        JSON.stringify(s.sent),
      );
    } finally {
      s.restore();
    }
  }

  // ── listPendingOrderApprovals ─────────────────────────────────────────
  {
    const {client, identity} = makeClient();
    const live = 'l'.repeat(64);
    const done = 'd'.repeat(64);
    const s = stub(identity, {
      state: {pendingOrderApprovals: {[live]: {orderHash: ORDER_HASH}, [done]: {orderHash: 'x'}}},
      docs: {[live]: proposalDoc(identity), [done]: proposalDoc(identity, {approved: 'u'})},
    });
    try {
      const pending = await client.listPendingOrderApprovals();
      check('listPendingOrderApprovals reports open proposals only, checked against the stream', pending.length === 1 && pending[0]!.id === live && pending[0]!.give.amount === '1000', JSON.stringify(pending));
    } finally {
      s.restore();
    }
  }

  // ── placeOrder ────────────────────────────────────────────────────────
  {
    const {client, identity, ownWire} = makeClient();
    const s = stub(identity, {
      meta: meta(ownWire, 0, 'agent'),
      state: {hasTreasury: true, requiresTreasury: '0', layer2: {}},
      ledger: () => ({$umid: 'umid-p', $summary: {commit: 1}, $responses: [{proposal: PROPOSAL}]}),
    });
    try {
      const r = await client.placeOrder({give: leg('1'), want: {chain: 'sep', amount: '0.001'}, expireMs: NOW + HOUR});
      check('placeOrder raises an order that needs approval instead of posting it', r.status === 'awaiting_approval' && s.posted.length === 0 && s.sent[0]?.$tx.$entry === 'proposeOrder');
    } finally {
      s.restore();
    }
  }
  {
    const {client, identity, ownWire} = makeClient();
    const s = stub(identity, {meta: meta(ownWire, 100), state: {hasTreasury: true, requiresTreasury: '0', layer2: {}}});
    try {
      const r = await client.placeOrder({give: leg('1'), want: {chain: 'sep', amount: '0.001'}, expireMs: NOW + HOUR});
      check('placeOrder posts an order that needs no approval', r.status === 'posted' && s.posted.length === 1 && s.sent.length === 0);
    } finally {
      s.restore();
    }
  }
  {
    // Judged free here, refused by the gateway: the SAME signed order is
    // raised for approval, once.
    const {client, identity, ownWire} = makeClient();
    const s = stub(identity, {
      meta: meta(ownWire, 100),
      state: {layer2: {}},
      orderReply: {status: 'fail', code: 'APPROVAL_REQUIRED', proposal: null, error: 'Order needs approval'},
      ledger: () => ({$umid: 'umid-p', $summary: {commit: 1}, $responses: [{proposal: PROPOSAL}]}),
    });
    try {
      const r = await client.placeOrder({give: leg('1'), want: {chain: 'sep', amount: '0.001'}, expireMs: NOW + HOUR});
      const tx = s.sent[0]?.$tx;
      check(
        "placeOrder raises the gateway-refused order for approval once, with the same signed order",
        r.status === 'awaiting_approval' && r.proposal === PROPOSAL && s.posted.length === 1 && s.sent.length === 1 &&
          tx?.$entry === 'proposeOrder' && tx.$i.maker.sig === r.sig && JSON.parse(s.posted[0]!).orderHash === r.orderHash,
        JSON.stringify({status: r.status, posted: s.posted.length, sent: s.sent.length}),
      );
    } finally {
      s.restore();
    }
  }
  {
    // Any other refusal is not turned into a proposal.
    const {client, identity, ownWire} = makeClient();
    const s = stub(identity, {meta: meta(ownWire, 100), state: {layer2: {}}, orderReply: {status: 'fail', error: 'Malformed order'}});
    try {
      let threw = false;
      try {
        await client.placeOrder({give: leg('1'), want: {chain: 'sep', amount: '0.001'}, expireMs: NOW + HOUR});
      } catch {
        threw = true;
      }
      check('placeOrder does not propose on any other gateway refusal', threw && s.sent.length === 0);
    } finally {
      s.restore();
    }
  }
  {
    const {client, identity} = makeClient();
    const s = stub(identity, {orderReply: {status: 'fail', code: 'APPROVAL_REQUIRED', proposal: null, error: 'Order needs approval'}});
    try {
      const signed = await client.createOrder({give: leg('1'), want: {chain: 'sep', amount: '0.001'}, expireMs: NOW + HOUR});
      const r = await rejects(client.postOrder(signed), 'TREASURY_GATED', /needs approval/);
      check("postOrder surfaces the gateway's APPROVAL_REQUIRED as TREASURY_GATED", r.ok, r.detail);
    } finally {
      s.restore();
    }
  }

  if (failed) {
    console.error(`\n${failed} failing`);
    process.exit(1);
  }
  console.log('\nall passed');
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
