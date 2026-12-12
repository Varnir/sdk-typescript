/**
 * payInvoice of TENANCY invoices and by tenancy MEMBERS (plan stage A; decisions
 * the tenancy invoice-payment decisions Q1, Q2, Q4, Q5). Faked at the client's seams: the agreed node
 * reads (`invoiceNodeRead`), the submit (`invoiceSend`) and the key listing (`listLedgerKeys`). Signing is real.
 * Nothing here is a live drill.
 */
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {VarnirClient} from '../src/varnir-client';
import {VarnirError} from '../src/errors';
import {invoiceIndexKey, invoiceQuote} from '../src/invoices';
import {onWirePublicKey} from '../src/pq-keys';
import {sha256} from '@noble/hashes/sha256';
import {bytesToHex, utf8ToBytes} from '@noble/hashes/utils';
import {quoteFee, shardIndexFor, shardStreamId, tenantMemberHash} from '../src/tenant-tag';

const OWN = VarnirClient.generateKey('secp256k1');
const ID = VarnirClient.computeIdentity(OWN.publicKeyHex);
const MERCHANT = 'ee'.repeat(32);
const WALLET = 'a1'.repeat(32);
const INV = 'd4'.repeat(32);
const TID = 'b7'.repeat(32);
const PTID = 'c8'.repeat(32);
const AMOUNT = '25500000';
const KEY = invoiceIndexKey('TRX-NILE', '#native', AMOUNT);
const FEES = {service: {bps: 100, min: '100000', flat: '0'}, deposit: null};
const HOUR = 3_600_000;

type Streams = Record<string, any>;

const feeConfig = (o: Record<string, unknown> = {}) => ({version: 3, shards: 4, rates: {transfer: {bps: 10, flat: '1000'}}, ...o});
const master = (tenantId: string, o: Record<string, unknown> = {}) => ({kind: 'varnir.tenant', tenantId, feeConfig: feeConfig(), signing: {mode: 'membership'}, suspended: false, ...o});
const copy = (tenantId: string, o: Record<string, unknown> = {}) => ({epoch: 1, validUntil: Date.now() + HOUR, tenantId, seq: 1, feeConfig: feeConfig(), suspended: false, creditPrices: {'invoice.service': 5}, ...o});
const shardOf = (tenantId: string, who: string) => shardStreamId(tenantId, shardIndexFor(who, feeConfig()));
const shardState = (tenantId: string, who: string, o: Record<string, unknown> = {}) => ({
  kind: 'varnir.tenant.shard',
  tenantId,
  index: shardIndexFor(who, feeConfig()),
  copy: copy(tenantId),
  ...o,
});
const tm = (tenantId: string, o: Record<string, unknown> = {}) => ({h: tenantMemberHash({tenantId}, ID), issued: 1000, expires: Date.now() + 24 * HOUR, m: tenantId, ...o});

/** A tenancy invoice of TID by MERCHANT; the payer is a hub user with 30 TRX unless patched. */
function world(patch: (s: Streams) => void = () => {}, key: {stake: number; policy: unknown} | null = {stake: 100, policy: null}) {
  const streams: Streams = {
    [INV]: {kind: 'varnir.invoice', state: 'open', creator: MERCHANT, wallet: WALLET, network: 'TRX-NILE', token: '#native', amount: AMOUNT, key: KEY, expires: Date.now() + HOUR, tenantId: TID, fees: FEES},
    [WALLET]: {owner: MERCHANT, openInvoices: {[KEY]: {invoiceId: INV, expires: Date.now() + HOUR}}},
    [ID]: {layer2: {'TRX-NILE': {'#native': {balance: '30000000'}}}},
    [TID]: master(TID),
    [shardOf(TID, MERCHANT)]: shardState(TID, MERCHANT),
    [PTID]: master(PTID),
  };
  patch(streams);
  const sent: {entry: any; label?: string}[] = [];
  const client = new VarnirClient({network: 'testnet', identity: ID, privateKeyHex: OWN.privateKeyHex} as never);
  const c = client as any;
  const reads: string[] = [];
  c.invoiceNodeRead = async (ids: string[]) =>
    new Map(
      ids.map((i) => {
        reads.push(i);
        if (streams[i] === 'unreadable') return [i, {doc: null, why: 'no quorum of nodes answered'}];
        return [i, i in streams ? {doc: JSON.parse(JSON.stringify(streams[i])), why: ''} : {doc: null, why: 'not found on 2 agreeing nodes'}];
      }),
    );
  let keyReads = 0;
  c.listLedgerKeys = async () => {
    keyReads++;
    return key ? [{publicKey: onWirePublicKey(OWN.publicKeyHex).publicKey, stake: key.stake, policy: key.policy}] : [];
  };
  c.invoiceSend = async (entry: any, label?: string) => {
    sent.push({entry, label});
    return {$umid: 'ab'.repeat(32), $streams: {new: []}};
  };
  // The tag-free switch (M-B): OFF unless a test sets it; an Error makes the read throw. Never a real node read.
  const tagFree: {on: boolean | Error; reads: {fresh?: boolean}[]} = {on: false, reads: []};
  c.readTagFreeFeesOn = async (o: {fresh?: boolean} = {}) => {
    tagFree.reads.push(o);
    if (tagFree.on instanceof Error) throw tagFree.on;
    return tagFree.on;
  };
  return {client, sent, streams, reads, keyReads: () => keyReads, tagFree};
}

async function rejects(p: Promise<unknown>): Promise<VarnirError> {
  try {
    await p;
  } catch (error) {
    assert.ok(error instanceof VarnirError, `expected a VarnirError, got ${String(error)}`);
    return error;
  }
  assert.fail('expected a rejection');
}

test("a hub payer pays a tenancy invoice: the creator's shard as $o.invoiceTenant, entered at the tenancy's node, s reported", async () => {
  const w = world();
  const paid = await w.client.payInvoice(INV);
  assert.equal(w.sent.length, 1);
  const {entry, label} = w.sent[0]!;
  assert.deepEqual(entry.$tx.$i.owner, {$stream: ID, network: 'TRX-NILE', token: '#native', amount: AMOUNT, invoiceId: INV, ref: INV});
  assert.deepEqual(entry.$tx.$o, {invoice: {$stream: INV}, wallet: {$stream: WALLET}, to: {$stream: MERCHANT}, invoiceTenant: {$stream: shardOf(TID, MERCHANT)}});
  assert.equal(label, TID);
  assert.equal(paid.serviceFee, invoiceQuote(FEES, AMOUNT).serviceFee);
  assert.equal(paid.serviceFee, '255000');
  assert.equal(paid.payerFee, '0');
  assert.deepEqual(paid.shardIds, {invoice: shardOf(TID, MERCHANT)});
});

test("a member of the invoice's own tenancy is tagged automatically (Q2): tag, its shard, invoiceTenant; debited a + t", async () => {
  const w = world((s) => (s[ID].tm = tm(TID)));
  const paid = await w.client.payInvoice(INV);
  const tx = w.sent[0]!.entry.$tx;
  const t = quoteFee(feeConfig(), 'transfer', AMOUNT);
  assert.equal(tx.$entry, 'payinvoice');
  assert.deepEqual(tx.$i.owner, {$stream: ID, network: 'TRX-NILE', token: '#native', amount: AMOUNT, tenant: {id: TID, version: 3, maxFee: t}, invoiceId: INV, ref: INV});
  assert.deepEqual(tx.$o, {to: {$stream: MERCHANT}, tenant: {$stream: shardOf(TID, ID)}, invoice: {$stream: INV}, wallet: {$stream: WALLET}, invoiceTenant: {$stream: shardOf(TID, MERCHANT)}});
  assert.deepEqual(tx.$r, {tenant: TID});
  assert.equal(w.sent[0]!.label, TID);
  assert.equal(paid.payerFee, t);
  assert.deepEqual(paid.shardIds, {invoice: shardOf(TID, MERCHANT), payer: shardOf(TID, ID)});
});

test('a member whose balance covers a but not a + t is refused before signing', async () => {
  const w = world((s) => {
    s[ID].tm = tm(TID);
    s[ID].layer2['TRX-NILE']['#native'].balance = AMOUNT;
  });
  const error = await rejects(w.client.payInvoice(INV));
  assert.equal(error.code, 'INSUFFICIENT_BALANCE');
  assert.match(error.message, /plus this identity's tenancy fee/);
  assert.equal(w.sent.length, 0);
});

test('a member of another tenancy must name it (Q2); named, it is tagged with that tenancy and entered at its node', async () => {
  const unnamed = world((s) => (s[ID].tm = tm(PTID)));
  const error = await rejects(unnamed.client.payInvoice(INV));
  assert.equal(error.code, 'VALIDATION');
  assert.match(error.message, new RegExp(`belongs to tenancy ${PTID}, not the invoice's.*pass tenant: \\{id: '${PTID}'\\}.*Nothing was signed`));
  assert.equal(unnamed.sent.length, 0);

  const w = world((s) => (s[ID].tm = tm(PTID)));
  const paid = await w.client.payInvoice(INV, {tenant: {id: PTID}});
  const tx = w.sent[0]!.entry.$tx;
  assert.equal(tx.$i.owner.tenant.id, PTID);
  assert.deepEqual(tx.$o.tenant, {$stream: shardOf(PTID, ID)});
  assert.deepEqual(tx.$o.invoiceTenant, {$stream: shardOf(TID, MERCHANT)});
  assert.equal(w.sent[0]!.label, PTID, "the payer's family: its shard is the tag's");
  assert.deepEqual(paid.shardIds, {invoice: shardOf(TID, MERCHANT), payer: shardOf(PTID, ID)});
});

test('a member paying a HUB invoice is tagged too (Q1: a member never pays untagged)', async () => {
  const w = world((s) => {
    s[INV].tenantId = null;
    delete s[INV].fees;
    s[ID].tm = tm(PTID);
  });
  await w.client.payInvoice(INV, {tenant: {id: PTID}});
  const tx = w.sent[0]!.entry.$tx;
  assert.equal(tx.$i.owner.tenant.id, PTID);
  assert.equal(tx.$o.invoiceTenant, undefined, 'a hub invoice names no shard of its own');
  // And without naming it: refused, never sent untagged.
  const u = world((s) => {
    s[INV].tenantId = null;
    s[ID].tm = tm(PTID);
  });
  assert.equal((await rejects(u.client.payInvoice(INV))).code, 'VALIDATION');
  assert.equal(u.sent.length, 0);
});

test('a membership record the tenancy revoked pays untagged (no member any more)', async () => {
  const revoked = world((s) => {
    s[ID].tm = tm(TID, {issued: 1000});
    s[TID].revokedBefore = 1000;
  });
  await revoked.client.payInvoice(INV);
  assert.equal(revoked.sent[0]!.entry.$tx.$i.owner.tenant, undefined);
});

test('no membership lease (testnet 1.0.168): a record past expires is still a member, tagged; a revoked one still pays untagged', async () => {
  const past = world((s) => (s[ID].tm = tm(TID, {expires: Date.now() - 24 * HOUR})));
  await past.client.payInvoice(INV);
  assert.deepEqual(past.sent[0]!.entry.$tx.$i.owner.tenant?.id, TID, 'tagged with its tenancy, as the ledger counts it a member');
  // Another tenancy's lapsed record still must be named (it is a member there).
  const other = world((s) => (s[ID].tm = tm(PTID, {expires: Date.now() - 24 * HOUR})));
  assert.equal((await rejects(other.client.payInvoice(INV))).code, 'VALIDATION');
  assert.equal(other.sent.length, 0);
  // asMember 'refuse' refuses it as a member too.
  const refuse = world((s) => (s[ID].tm = tm(TID, {expires: Date.now() - 24 * HOUR})));
  assert.equal((await rejects(refuse.client.payInvoice(INV, {asMember: 'refuse'}))).code, 'VALIDATION');
  // Revocation is still judged.
  const revoked = world((s) => {
    s[ID].tm = tm(TID, {issued: 1000, expires: Date.now() - 24 * HOUR});
    s[TID].revokedBefore = 1000;
  });
  await revoked.client.payInvoice(INV);
  assert.equal(revoked.sent[0]!.entry.$tx.$i.owner.tenant, undefined);
});

test('a named tenancy the payer is not a member of is refused before signing', async () => {
  const w = world();
  const error = await rejects(w.client.payInvoice(INV, {tenant: {id: PTID}}));
  assert.equal(error.code, 'TENANT_NOT_MEMBER');
  assert.equal(w.sent.length, 0);
  assert.equal((await rejects(w.client.payInvoice(INV, {tenant: {id: 'nope'}}))).code, 'VALIDATION');
});

test("a member of a tenancy that signs live is refused before signing (Q5): its gateway cannot pay invoices", async () => {
  const w = world((s) => {
    s[ID].tm = tm(TID);
    s[TID].signing = {mode: 'live'};
  });
  const error = await rejects(w.client.payInvoice(INV));
  assert.equal(error.code, 'TENANT_NEEDS_GATEWAY');
  assert.match(error.message, /signs every transfer itself.*Pay its address on L1/);
  assert.equal(w.sent.length, 0);
});

test('the tenancy cannot price the payment now: no invoice.service price, a lapsed or missing copy: retryable, nothing signed', async () => {
  const cases: [string, (s: Streams) => void, RegExp][] = [
    ['no price', (s) => (s[shardOf(TID, MERCHANT)].copy.creditPrices = {}), /no invoice\.service credit price/],
    ['lapsed copy', (s) => (s[shardOf(TID, MERCHANT)].copy.validUntil = Date.now() - 1), /copy has lapsed/],
    ['no copy', (s) => delete s[shardOf(TID, MERCHANT)].copy, /no fee config copy yet/],
    ['other epoch', (s) => (s[shardOf(TID, MERCHANT)].copy.epoch = 2), /another contract epoch/],
  ];
  for (const [name, patch, re] of cases) {
    const w = world(patch);
    const error = await rejects(w.client.payInvoice(INV));
    assert.equal(error.code, 'NODE_UNREACHABLE', name);
    assert.equal(error.retryable, true, name);
    assert.match(error.message, re, name);
    assert.equal(w.sent.length, 0, name);
  }
});

test("the creator's shard follows the shard's own copy (a reshard in flight), as the ledger proves it", async () => {
  // The master places the creator on a hashed shard, whose copy already moved it to reserved shard 256.
  const moved = feeConfig({priority: {[MERCHANT]: 256}});
  const w = world((s) => {
    s[shardOf(TID, MERCHANT)].copy.feeConfig = moved;
    s[shardStreamId(TID, 256)] = {kind: 'varnir.tenant.shard', tenantId: TID, index: 256, copy: copy(TID, {feeConfig: moved})};
  });
  await w.client.payInvoice(INV);
  assert.deepEqual(w.sent[0]!.entry.$tx.$o.invoiceTenant, {$stream: shardStreamId(TID, 256)});
});

test("an unreadable shard, or shards that are not the tenancy's, is refused before signing (retryable)", async () => {
  const unreadable = world((s) => {
    s[shardOf(TID, MERCHANT)] = 'unreadable';
    s[TID] = 'unreadable';
  });
  const e1 = await rejects(unreadable.client.payInvoice(INV));
  assert.equal(e1.code, 'NODE_UNREACHABLE');
  assert.match(e1.message, /could not be read from the ledger nodes/);
  const wrong = world((s) => (s[shardOf(TID, MERCHANT)].tenantId = PTID));
  assert.equal((await rejects(wrong.client.payInvoice(INV))).code, 'NODE_UNREACHABLE');
  assert.equal(wrong.sent.length, 0);
});

test('a malformed tenancy invoice (no fee terms) is paid fee-free naming no shard, as the ledger pays it', async () => {
  const w = world((s) => delete s[INV].fees);
  const paid = await w.client.payInvoice(INV);
  assert.equal(w.sent[0]!.entry.$tx.$o.invoiceTenant, undefined);
  assert.equal(w.sent[0]!.label, undefined);
  assert.equal(paid.serviceFee, '0');
});

test('Q4: a payment that names a tenancy is never raised for approval: governed key tagged, treasury threshold, coSignOver', async () => {
  const governed = world((s) => (s[ID].tm = tm(TID)), {stake: 0, policy: {rules: {}}});
  const e1 = await rejects(governed.client.payInvoice(INV));
  assert.equal(e1.code, 'VALIDATION');
  assert.match(e1.message, /spending policy cannot send a payment tagged/);
  assert.equal(governed.sent.length, 0);

  const treasury = world((s) => Object.assign(s[ID], {hasTreasury: true, requiresTreasury: '1000'}), {stake: 0, policy: null});
  const e2 = await rejects(treasury.client.payInvoice(INV));
  assert.equal(e2.code, 'VALIDATION');
  assert.match(e2.message, /co-signer's or the treasury's approval.*a tenancy invoice/);
  assert.equal(treasury.sent.length, 0);

  const cosign = world(() => {}, {stake: 0, policy: {coSignOver: '1000'}});
  assert.match((await rejects(cosign.client.payInvoice(INV))).message, /approval/);
  assert.equal(cosign.sent.length, 0);

  // The owner key of a treasury identity pays directly; a governed key under its threshold pays untagged as a hub payer.
  const owner = world((s) => Object.assign(s[ID], {hasTreasury: true, requiresTreasury: '1000'}), {stake: 100, policy: null});
  await owner.client.payInvoice(INV);
  assert.equal(owner.sent.length, 1);
  const under = world(() => {}, {stake: 0, policy: {coSignOver: '999999999999'}});
  await under.client.payInvoice(INV);
  assert.equal(under.sent.length, 1);
});

test('a key the identity does not list is refused before a payment that names a tenancy; a hub payment of a hub invoice never reads the keys', async () => {
  const w = world(() => {}, null);
  const notListed = await rejects(w.client.payInvoice(INV));
  assert.match(notListed.message, /not found among the identity's ledger keys/);
  assert.equal(notListed.code, 'NODE_UNREACHABLE', 'review L5: retryable');
  assert.equal(w.sent.length, 0);
  const hub = world((s) => {
    s[INV].tenantId = null;
    delete s[INV].fees;
  }, null);
  await hub.client.payInvoice(INV);
  assert.equal(hub.keyReads(), 0);
  assert.equal(hub.sent.length, 1);
  assert.equal(hub.sent[0]!.label, undefined);
});

// ── review fixes ─────────────────────────────────────────────────────────────

const OWN_KEY_HASH = bytesToHex(sha256(utf8ToBytes(onWirePublicKey(OWN.publicKeyHex).publicKey)));

test('review M1: a stake-80 key on a treasury identity raises a proposal over the threshold (CryptoTransfer), so it is refused; under it, it pays', async () => {
  const over = world((s) => Object.assign(s[ID], {hasTreasury: true, requiresTreasury: '1000'}), {stake: 80, policy: null});
  assert.match((await rejects(over.client.payInvoice(INV))).message, /approval/);
  assert.equal(over.sent.length, 0);
  const under = world((s) => Object.assign(s[ID], {hasTreasury: true, requiresTreasury: '999999999999'}), {stake: 80, policy: null});
  await under.client.payInvoice(INV);
  assert.equal(under.sent.length, 1);
});

test("review L5: the key's spending policy is read from the agreed identity read (restrictions[hash]), not only the key listing", async () => {
  const w = world((s) => {
    s[ID].tm = tm(TID);
    s[ID].restrictions = {[OWN_KEY_HASH]: {version: 1, scopes: [], policy: {rules: {}}}};
  }, {stake: 0, policy: null});
  assert.match((await rejects(w.client.payInvoice(INV))).message, /spending policy/);
  assert.equal(w.sent.length, 0);
});

test('review M2: a member of another tenancy that revoked it pays untagged; a suspended one is refused plainly; an absent one pays untagged', async () => {
  const revoked = world((s) => {
    s[ID].tm = tm(PTID, {issued: 1000});
    s[PTID].revokedBefore = 1000;
  });
  await revoked.client.payInvoice(INV);
  assert.equal(revoked.sent[0]!.entry.$tx.$i.owner.tenant, undefined);

  const suspended = world((s) => {
    s[ID].tm = tm(PTID);
    s[PTID].suspended = true;
  });
  const e = await rejects(suspended.client.payInvoice(INV));
  assert.equal(e.code, 'CONTRACT_REJECTED');
  assert.match(e.message, /revoked or suspended\): leave the tenancy, or pay the invoice's address on L1\. Nothing was signed\./);
  assert.equal(suspended.sent.length, 0);

  const ownSuspended = world((s) => {
    s[ID].tm = tm(TID);
    s[TID].suspended = true;
  });
  assert.match((await rejects(ownSuspended.client.payInvoice(INV))).message, /suspended.*Nothing was signed/);

  const gone = world((s) => {
    s[ID].tm = tm(PTID);
    delete s[PTID];
  });
  await gone.client.payInvoice(INV);
  assert.equal(gone.sent[0]!.entry.$tx.$i.owner.tenant, undefined);

  const unreadable = world((s) => {
    s[ID].tm = tm(PTID);
    s[PTID] = 'unreadable';
  });
  assert.equal((await rejects(unreadable.client.payInvoice(INV))).code, 'NODE_UNREACHABLE');
  assert.equal(unreadable.sent.length, 0);
});

test("review nit: a record naming the invoice's own tenancy that does not match it says so, not 'another tenancy'", async () => {
  const w = world((s) => (s[ID].tm = tm(TID, {h: 'ff'.repeat(32)})));
  const e = await rejects(w.client.payInvoice(INV));
  assert.match(e.message, /names this invoice's tenancy but does not match it/);
  assert.doesNotMatch(e.message, /not the invoice's/);
});

test("review M3: asMember 'refuse' (wallet window, agent tool) refuses any live member in plain words; a non-member pays", async () => {
  for (const record of [tm(TID), tm(PTID)]) {
    const w = world((s) => (s[ID].tm = record));
    const e = await rejects(w.client.payInvoice(INV, {asMember: 'refuse'}));
    assert.equal(e.message, `This identity belongs to tenancy ${record.m}; paying invoices from the balance as a tenancy member is not available here yet. Pay the invoice's address on L1. Nothing was signed.`);
    assert.equal(w.sent.length, 0);
  }
  const hub = world();
  await hub.client.payInvoice(INV, {asMember: 'refuse'});
  assert.equal(hub.sent.length, 1);
  assert.equal((await rejects(hub.client.payInvoice(INV, {asMember: 'nope' as never}))).code, 'VALIDATION');
});

test('review L3: the shard copy is judged at $expire, the latest the payment can land (no membership lease: a record ending before it is still a member)', async () => {
  const expireAt = Date.now() + 120_000;
  const lease = world((s) => (s[ID].tm = tm(TID, {expires: Date.now() + 60_000})));
  await lease.client.payInvoice(INV, {expireAt});
  assert.equal(lease.sent[0]!.entry.$tx.$i.owner.tenant?.id, TID, 'still a member: tagged');
  const copyLapses = world((s) => (s[shardOf(TID, MERCHANT)].copy.validUntil = Date.now() + 60_000));
  assert.match((await rejects(copyLapses.client.payInvoice(INV, {expireAt}))).message, /copy has lapsed/);
  assert.equal(copyLapses.sent.length, 0);
});

test("review L1: an untagged payment of a sub-tenancy's invoice enters at its family root (the copy's parentId)", async () => {
  const w = world((s) => (s[shardOf(TID, MERCHANT)].copy.parentId = PTID));
  await w.client.payInvoice(INV);
  assert.equal(w.sent[0]!.label, PTID);
});

// ── stage C: quotePayInvoice (the wallet window's preview) and maxPayerFee (display = sign) ──────────────────────

test("stage C: quotePayInvoice reports what payInvoice would sign (kind, the payer's tag, both fees, shards) and signs nothing", async () => {
  const w = world((s) => (s[ID].tm = tm(TID)));
  const quote = await w.client.quotePayInvoice(INV);
  const t = quoteFee(feeConfig(), 'transfer', AMOUNT);
  assert.deepEqual(quote, {
    invoiceId: INV,
    kind: 'tenancy',
    network: 'TRX-NILE',
    token: '#native',
    amount: AMOUNT,
    creator: MERCHANT,
    wallet: WALLET,
    invoiceTenantId: TID,
    payerTenantId: TID,
    serviceFee: invoiceQuote(FEES, AMOUNT).serviceFee,
    payerFee: t,
    shardIds: {invoice: shardOf(TID, MERCHANT), payer: shardOf(TID, ID)},
    keyChecked: false,
  });
  assert.equal(w.sent.length, 0);
  assert.equal(w.keyReads(), 0, 'without publicKeyHex the approval check is left to payInvoice');
  const paid = await w.client.payInvoice(INV, {maxPayerFee: quote.payerFee});
  assert.equal(paid.payerFee, quote.payerFee);
  assert.equal(paid.serviceFee, quote.serviceFee);
});

test('stage C: quotePayInvoice needs no owner key, and throws the refusals payInvoice throws (same code, same words)', async () => {
  const cases: [string, (s: Streams) => void][] = [
    ['other tenancy unnamed', (s) => (s[ID].tm = tm(PTID))],
    ['live signing', (s) => {
      s[ID].tm = tm(TID);
      s[TID].signing = {mode: 'live'};
    }],
    ['unpriceable', (s) => (s[shardOf(TID, MERCHANT)].copy.creditPrices = {})],
    ['short with fee', (s) => {
      s[ID].tm = tm(TID);
      s[ID].layer2['TRX-NILE']['#native'].balance = AMOUNT;
    }],
  ];
  for (const [name, patch] of cases) {
    const w = world(patch);
    const reader = new VarnirClient({network: 'testnet', identity: ID, apiKey: VarnirClient.generateKey('secp256k1')} as never) as any;
    reader.invoiceNodeRead = (w.client as any).invoiceNodeRead;
    const fromQuote = await rejects(reader.quotePayInvoice(INV));
    const fromPay = await rejects(w.client.payInvoice(INV));
    assert.equal(fromQuote.code, fromPay.code, name);
    assert.equal(fromQuote.message, fromPay.message, name);
    assert.equal(w.sent.length, 0, name);
  }
});

test('stage C: quotePayInvoice with publicKeyHex runs the approval check (Q4) for that key', async () => {
  const governed = world((s) => (s[ID].tm = tm(TID)), {stake: 0, policy: {rules: {}}});
  const e = await rejects(governed.client.quotePayInvoice(INV, {publicKeyHex: OWN.publicKeyHex}));
  assert.match(e.message, /spending policy cannot send a payment tagged/);
  const owner = world((s) => (s[ID].tm = tm(TID)));
  assert.equal((await owner.client.quotePayInvoice(INV, {publicKeyHex: OWN.publicKeyHex})).keyChecked, true);
  assert.equal(owner.keyReads(), 1);
});

test('stage C: maxPayerFee refuses before signing when the tenancy fee rose above the approved one; equal or lower pays', async () => {
  const w = world((s) => (s[ID].tm = tm(TID)));
  const quote = await w.client.quotePayInvoice(INV);
  w.streams[TID].feeConfig = feeConfig({rates: {transfer: {bps: 20, flat: '1000'}}});
  const e = await rejects(w.client.payInvoice(INV, {maxPayerFee: quote.payerFee}));
  assert.equal(e.code, 'PRICE_TOO_HIGH');
  assert.match(e.message, /above the .* it was approved with.*Nothing was signed/);
  assert.equal(w.sent.length, 0);
  // An untagged quote (fee 0) never lets a now-tagged payment with a fee through.
  const hub = world();
  assert.equal((await hub.client.quotePayInvoice(INV)).payerTenantId, null);
  hub.streams[ID].tm = tm(TID);
  assert.equal((await rejects(hub.client.payInvoice(INV, {maxPayerFee: '0'}))).code, 'PRICE_TOO_HIGH');
  assert.equal(hub.sent.length, 0);
  await w.client.payInvoice(INV, {maxPayerFee: '999999999'});
  assert.equal(w.sent.length, 1);
  assert.equal((await rejects(w.client.payInvoice(INV, {maxPayerFee: '1.5'}))).code, 'VALIDATION');
});

// ── M-B: tag-free fees on, a member's tagged payment is held, not refused (the held-fee decision for policy members)

const HUB = (s: Streams) => {
  s[INV].tenantId = null;
  delete s[INV].fees;
};

test('M-B: a policy key pays a tagged member payment with the switch ON; OFF it is refused as before; the switch is read fresh before signing', async () => {
  const off = world((s) => (s[ID].tm = tm(TID)), {stake: 0, policy: {rules: {}}});
  assert.match((await rejects(off.client.payInvoice(INV))).message, /spending policy cannot send a payment tagged/);
  assert.equal(off.sent.length, 0);
  assert.deepEqual(off.tagFree.reads, [{fresh: true}]);

  const on = world((s) => (s[ID].tm = tm(TID)), {stake: 0, policy: {rules: {}}});
  on.tagFree.on = true;
  const paid = await on.client.payInvoice(INV);
  assert.equal(on.sent.length, 1);
  const tx = on.sent[0]!.entry.$tx;
  assert.equal(tx.$entry, 'payinvoice');
  assert.equal(tx.$i.owner.tenant.id, TID);
  assert.equal(tx.$i.owner.tenant.maxFee, quoteFee(feeConfig(), 'transfer', AMOUNT));
  assert.deepEqual(tx.$o.tenant, {$stream: shardOf(TID, ID)});
  assert.equal(paid.payerFee, quoteFee(feeConfig(), 'transfer', AMOUNT));
  assert.deepEqual(on.tagFree.reads, [{fresh: true}]);
});

test('M-B: a tagged member payment that needs approval (treasury threshold, coSignOver) is sent with the switch ON, refused OFF', async () => {
  const cases: [string, (s: Streams) => void, {stake: number; policy: unknown}, {tenant?: {id: string}}?][] = [
    ['treasury threshold', (s) => Object.assign(s[ID], {tm: tm(TID), hasTreasury: true, requiresTreasury: '1000'}), {stake: 0, policy: null}],
    ['coSignOver', (s) => (s[ID].tm = tm(TID)), {stake: 0, policy: {coSignOver: '1000'}}],
    [
      'hub invoice, treasury threshold',
      (s) => {
        HUB(s);
        Object.assign(s[ID], {tm: tm(TID), hasTreasury: true, requiresTreasury: '1000'});
      },
      {stake: 0, policy: null},
      {tenant: {id: TID}},
    ],
  ];
  for (const [name, patch, key, opts = {}] of cases) {
    const off = world(patch, key);
    assert.match((await rejects(off.client.payInvoice(INV, opts))).message, /approval|spending policy/, name);
    assert.equal(off.sent.length, 0, name);
    const on = world(patch, key);
    on.tagFree.on = true;
    await on.client.payInvoice(INV, opts);
    assert.equal(on.sent.length, 1, name);
    assert.equal(on.sent[0]!.entry.$tx.$i.owner.tenant.id, TID, name);
  }
});

test('M-B: a switch read that fails is OFF: the tagged policy-key payment is still refused before signing', async () => {
  const w = world((s) => (s[ID].tm = tm(TID)), {stake: 0, policy: {rules: {}}});
  w.tagFree.on = new Error('no node answered');
  const e = await rejects(w.client.payInvoice(INV));
  assert.equal(e.code, 'VALIDATION');
  assert.match(e.message, /spending policy cannot send a payment tagged/);
  assert.equal(w.sent.length, 0);
});

test('M-B: an UNTAGGED payment of a tenancy invoice that needs approval stays refused with the switch ON (not an M-B case)', async () => {
  const w = world((s) => Object.assign(s[ID], {hasTreasury: true, requiresTreasury: '1000'}), {stake: 0, policy: null});
  w.tagFree.on = true;
  assert.match((await rejects(w.client.payInvoice(INV))).message, /approval.*a tenancy invoice/);
  assert.equal(w.sent.length, 0);
  assert.deepEqual(w.tagFree.reads, [], 'no member tag: the switch is never read');
});

test("M-B: the owner key's direct member payment is unchanged and never reads the switch", async () => {
  const w = world((s) => (s[ID].tm = tm(TID)));
  w.tagFree.on = true;
  await w.client.payInvoice(INV);
  assert.equal(w.sent.length, 1);
  assert.deepEqual(w.tagFree.reads, []);
});

test('M-B: quotePayInvoice with publicKeyHex gives the same answer (switch read from the cache, not fresh)', async () => {
  const w = world((s) => (s[ID].tm = tm(TID)), {stake: 0, policy: {rules: {}}});
  w.tagFree.on = true;
  const quote = await w.client.quotePayInvoice(INV, {publicKeyHex: OWN.publicKeyHex});
  assert.equal(quote.payerFee, quoteFee(feeConfig(), 'transfer', AMOUNT));
  assert.deepEqual(w.tagFree.reads, [{fresh: false}]);
});

test('M-B: a raised payment reports the escrowed tenancy fee on its proposal, as a transfer proposal does', async () => {
  const w = world((s) => Object.assign(s[ID], {tm: tm(TID), hasTreasury: true, requiresTreasury: '1000'}), {stake: 0, policy: null});
  w.tagFree.on = true;
  const c = w.client as any;
  const PROP = 'f1'.repeat(32);
  const fee = quoteFee(feeConfig(), 'transfer', AMOUNT);
  const escrow = {state: 'held', shard: shardOf(TID, ID), tenantId: TID, fee, asset: 'TRX-NILE:#native'};
  c.invoiceSend = async () => ({$umid: 'ab'.repeat(32), $streams: {new: [{id: PROP}]}});
  c.readStreamDoc = async (id: string) =>
    id === PROP
      ? {requiresTreasury: true, umid: 'ab'.repeat(32), entry: 'payinvoice', request: {$stream: ID}, recipient: {stream: MERCHANT}, invoice: {id: INV, wallet: WALLET}, tenantFee: escrow, expiresAt: new Date(Date.now() + HOUR).toISOString()}
      : null;
  const paid = await w.client.payInvoice(INV);
  assert.deepEqual(paid.proposal, {id: PROP, umid: 'ab'.repeat(32), tenantFee: escrow});
});

// ── M-B: confirming a payinvoice proposal (Varnir.CryptoTransfer's confirm branch for entry `payinvoice`)

function confirmWorld(patch: (s: Streams) => void, proposal: Record<string, unknown>) {
  const w = world(patch);
  const c = w.client as any;
  const PROP = 'f2'.repeat(32);
  c.readStreamDoc = async (id: string) => (id === PROP ? JSON.parse(JSON.stringify(proposal)) : null);
  // A confirming key: stake 100, not the key that raised the proposal.
  c.listLedgerKeys = async () => [{publicKey: onWirePublicKey(OWN.publicKeyHex).publicKey, stake: 100, role: 'owner', policy: null}];
  c.listWallets = async () => {
    throw new Error('a payinvoice confirm must not look for an L1 wallet');
  };
  const posted: any[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (_url: unknown, init?: {body?: string}) => {
    posted.push(JSON.parse(String(init?.body)));
    return new Response(JSON.stringify({$umid: 'cd'.repeat(32), $summary: {commit: 1}}), {status: 200, headers: {'content-type': 'application/json'}});
  }) as typeof globalThis.fetch;
  return {...w, PROP, posted, restore: () => (globalThis.fetch = original)};
}

const heldProposal = (o: Record<string, unknown> = {}) => ({
  requiresTreasury: true,
  umid: 'ab'.repeat(32),
  entry: 'payinvoice',
  request: {$stream: ID, network: 'TRX-NILE', token: '#native', amount: AMOUNT, invoiceId: INV, ref: INV, tenant: {id: TID, version: 3, maxFee: '26500'}},
  recipient: {stream: MERCHANT},
  invoice: {id: INV, wallet: WALLET},
  tenantFee: {state: 'held', shard: shardOf(TID, ID), tenantId: TID, fee: '26500', asset: 'TRX-NILE:#native'},
  proposedBy: 'ee'.repeat(32),
  expiresAt: new Date(Date.now() + HOUR).toISOString(),
  ...o,
});

test('M-B: confirmTransfer of a payinvoice proposal names $o.to, $o.invoice, $o.wallet, the escrow shard and the invoice tenancy shard; no wallet', async () => {
  const w = confirmWorld((s) => (s[ID].tm = tm(TID)), heldProposal());
  try {
    const proposal = await w.client.getTransferProposal(w.PROP);
    assert.deepEqual(proposal!.invoice, {id: INV, wallet: WALLET});
    assert.equal(proposal!.entry, 'payinvoice');
    const r = await w.client.confirmTransfer(w.PROP);
    assert.equal(r.umid, 'cd'.repeat(32));
    assert.equal(r.wallet, undefined);
    assert.equal(w.posted.length, 1);
    assert.deepEqual(w.posted[0].$tx.$o, {
      approved: {$stream: w.PROP},
      to: {$stream: MERCHANT},
      tenant: {$stream: shardOf(TID, ID)},
      invoice: {$stream: INV},
      wallet: {$stream: WALLET},
      invoiceTenant: {$stream: shardOf(TID, MERCHANT)},
    });
  } finally {
    w.restore();
  }
});

test('M-B: confirming a hub invoice payinvoice proposal names no invoice tenancy shard', async () => {
  const w = confirmWorld(HUB, heldProposal());
  try {
    await w.client.confirmTransfer(w.PROP);
    assert.deepEqual(w.posted[0].$tx.$o, {approved: {$stream: w.PROP}, to: {$stream: MERCHANT}, tenant: {$stream: shardOf(TID, ID)}, invoice: {$stream: INV}, wallet: {$stream: WALLET}});
  } finally {
    w.restore();
  }
});

test('M-B: a payinvoice proposal that records no invoice is refused before signing; an unreadable invoice is retryable', async () => {
  const noInvoice = confirmWorld(() => {}, heldProposal({invoice: undefined}));
  try {
    const e = await rejects(noInvoice.client.confirmTransfer(noInvoice.PROP));
    assert.equal(e.code, 'VALIDATION');
    assert.match(e.message, /does not record its invoice/);
    assert.equal(noInvoice.posted.length, 0);
  } finally {
    noInvoice.restore();
  }
  const unreadable = confirmWorld((s) => (s[INV] = 'unreadable'), heldProposal());
  try {
    assert.equal((await rejects(unreadable.client.confirmTransfer(unreadable.PROP))).code, 'NODE_UNREACHABLE');
    assert.equal(unreadable.posted.length, 0);
  } finally {
    unreadable.restore();
  }
});
