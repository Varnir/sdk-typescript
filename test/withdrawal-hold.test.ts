/**
 * The new-recipient withdrawal hold (the new-recipient hold design), SDK
 * side: reading a hold off a send's result ($responses first, the created
 * streams as the fallback) for BOTH an L1 withdrawal and a ledger transfer;
 * waitForTransfer refusing a held payment at once; the four hold entries'
 * transaction shapes; the new error codes; and the pure key/setting helpers.
 *
 * The ledger replies below are the shapes Varnir.CryptoTransfer returns
 * (its new-address-hold block; the contract's own tests run the
 * contract itself), and the refusal strings are the contract's own. A send
 * whose response carries no hold behaves exactly as before.
 *
 * Plain assertions run by tsx, same shape as send-speed.test.ts. No network:
 * every fetch is answered by `stub` below.
 */
import {VarnirClient} from '../src/varnir-client';
import {verifyPayload} from '../src/pq-keys';
import {VarnirError, classifyRejectionMessage} from '../src/errors';
import {entryNodeOrder, tenantEntryLabel} from '../src/entry-node';
import {
  heldInvoiceWallet,
  holdFromResponses,
  isPlausibleHoldCode,
  ledgerHoldKey,
  normaliseHoldCode,
  parseTransferHold,
  readWithdrawalHoldSetting,
  withdrawalHoldKey,
} from '../src/withdrawal-hold';

let failed = 0;
function check(behaviour: string, ok: boolean, detail?: string) {
  if (ok) console.log(`✔️  PASS  ${behaviour}`);
  else {
    failed++;
    console.error(`❌ FAIL  ${behaviour}${detail ? ` - ${detail}` : ''}`);
  }
}

const own = VarnirClient.generateKey();
const identity = VarnirClient.computeIdentity(own.publicKeyHex);
const other = VarnirClient.generateKey();
const RECIPIENT_IDENTITY = 'f'.repeat(64);
const EXTERNAL_ADDRESS = 'TLyqzVGLV1srkB7dToTAEqgDSfPtXRJZYH';
const UMID = 'a'.repeat(64);
const PRESIGN = 'c'.repeat(64);
const L2HOLD = 'd'.repeat(64);
const FEE_STREAM = 'e'.repeat(64);
const CODE = 'ABCD-EFGH-JKMN-PQRS';
const FUTURE = new Date(Date.now() + 20 * 3_600_000).toISOString();
const PAST = new Date(Date.now() - 60_000).toISOString();

(VarnirClient as unknown as {withdrawalSpeedRetryDelayMs: number}).withdrawalSpeedRetryDelayMs = 5;

function makeClient(opts: {privateKeyHex?: string; identity?: string; ledgerNodes?: string[]} = {}): VarnirClient {
  return new VarnirClient({
    network: 'testnet',
    identity: opts.identity ?? identity,
    privateKeyHex: opts.privateKeyHex ?? own.privateKeyHex,
    endpoints: {gateways: ['http://g.invalid'], ledgerNodes: opts.ledgerNodes ?? ['http://node.invalid'], apiBaseUrl: 'http://api.invalid'},
  });
}

interface StubOptions {
  /** What the ledger answers a `$tx` POST with, in order (the last repeats). */
  ledger?: Array<{$responses?: unknown[]; $streams?: {new?: {id: string}[]}}>;
  /** Stream documents served by GET /console/stream/<id>; a function is called per read. */
  streams?: Record<string, unknown | (() => unknown)>;
  receipt?: unknown;
}

function stub(opts: StubOptions = {}) {
  const sent: any[] = [];
  const sentTo: string[] = [];
  const gets: string[] = [];
  const speedCalls: string[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (url: string, init?: {method?: string; body?: string}) => {
    const target = String(url);
    const json = (status: number, body: unknown) => {
      const text = JSON.stringify(body);
      return {ok: status >= 200 && status < 300, status, text: async () => text, json: async () => JSON.parse(text)};
    };
    if (target.includes('/api/withdrawals/speed')) {
      speedCalls.push(String(init?.body));
      return json(200, {ok: true});
    }
    if (init?.body !== undefined && String(init.body).includes('$tx')) {
      sent.push(JSON.parse(String(init.body)));
      sentTo.push(target);
      const replies = opts.ledger ?? [{}];
      const reply = replies[Math.min(sent.length - 1, replies.length - 1)];
      return json(200, {$umid: sent.length === 1 ? UMID : `${sent.length}`.padStart(64, '0'), $summary: {commit: 1}, ...reply});
    }
    gets.push(target);
    if (target.includes('/wallets/by-address/')) return json(404, {status: 404, error: 'not found'});
    if (target.includes('/receipt/')) return json(200, opts.receipt ?? 'Invalid UMID');
    const match = /\/console\/stream\/([^/?]+)$/.exec(target);
    if (match) {
      const id = decodeURIComponent(match[1]!);
      const entry = opts.streams?.[id];
      const doc = typeof entry === 'function' ? (entry as () => unknown)() : entry;
      // Every stream a committed transaction created exists on the ledger, so
      // one the test did not describe is served as a plain document.
      const created = (opts.ledger ?? []).some((r) => r.$streams?.new?.some((c) => c.id === id));
      return json(200, doc ?? (created ? {_id: id} : {error: 'Stream not found'}));
    }
    return json(200, {tokens: {}});
  }) as unknown as typeof fetch;
  return {sent, sentTo, gets, speedCalls, restore: () => void (globalThis.fetch = original)};
}

async function run<T>(opts: StubOptions, fn: () => Promise<T>) {
  const cap = stub(opts);
  let result: T | undefined;
  let error: any;
  try {
    result = await fn();
  } catch (e) {
    error = e;
  } finally {
    cap.restore();
  }
  return {result, error, cap};
}

const heldBlock = (extra: Record<string, unknown> = {}) => ({reason: 'new-address', until: FUTURE, state: 'held', failedAttempts: 0, ...extra});

async function main() {
  // ── No hold: nothing changes. ────────────────────────────────────────────
  {
    const {result, error, cap} = await run(
      {ledger: [{$responses: [{layer2: []}], $streams: {new: [{id: PRESIGN}, {id: FEE_STREAM}]}}], streams: {[PRESIGN]: {toAddress: EXTERNAL_ADDRESS, wallet: 'w'}}},
      () => makeClient().send({chain: 'niles', to: EXTERNAL_ADDRESS, amount: '1'}),
    );
    check('no hold: send succeeds', !error, String(error));
    check('no hold: no `hold` on the result', result !== undefined && !('hold' in (result as object)));
    check('no hold: settledOn l1, speed economy', result?.settledOn === 'l1' && result?.speed === 'economy');
    const streamReads = cap.gets.filter((g) => g.includes('/console/stream/'));
    check('no hold: one read per created stream, as before', streamReads.length === 2, JSON.stringify(streamReads));
    check('no hold: the sign tx is unchanged', cap.sent.length === 1 && cap.sent[0].$tx.$entry === 'sign');
  }

  // ── Held L1, reported in $responses. ─────────────────────────────────────
  {
    const {result, error, cap} = await run(
      {
        ledger: [{$responses: [{layer2: [], hold: heldBlock({id: PRESIGN})}], $streams: {new: [{id: PRESIGN}]}}],
        streams: {[PRESIGN]: {toAddress: EXTERNAL_ADDRESS}},
      },
      () => makeClient().send({chain: 'niles', to: EXTERNAL_ADDRESS, amount: '1', speed: 'instant'}),
    );
    check('held L1 ($responses): succeeds', !error, String(error));
    const hold = result?.hold;
    check('held L1 ($responses): hold id is the presign', hold?.id === PRESIGN, JSON.stringify(hold));
    check('held L1 ($responses): state held, kind l1, reason new-address', hold?.state === 'held' && hold?.kind === 'l1' && hold?.reason === 'new-address');
    check('held L1 ($responses): emailed unknown yet (null), 5 attempts', hold?.emailed === null && hold?.attemptsLeft === 5);
    check('held L1: still settledOn l1 with the chosen speed', result?.settledOn === 'l1' && result?.speed === 'instant');
    check('held L1: the explicit speed is still recorded', cap.speedCalls.length === 1 && result?.speedRecorded === true);
    check('held L1: no proposal', result?.proposal === undefined);
  }

  // ── Held L1, found by reading the created stream. ────────────────────────
  {
    const {result} = await run(
      {
        ledger: [{$responses: [{layer2: []}], $streams: {new: [{id: PRESIGN}, {id: FEE_STREAM}]}}],
        streams: {[PRESIGN]: {toAddress: EXTERNAL_ADDRESS, wallet: 'w', hold: heldBlock({notify: {sentAt: PAST}})}},
      },
      () => makeClient().send({chain: 'niles', to: EXTERNAL_ADDRESS, amount: '1'}),
    );
    check('held L1 ($streams.new fallback): hold id from the stream', result?.hold?.id === PRESIGN, JSON.stringify(result?.hold));
    check('held L1 ($streams.new fallback): emailed true once notify.sentAt is set', result?.hold?.emailed === true);
    check('held L1, omitted speed: economy, nothing recorded', result?.speed === 'economy' && result?.speedRecorded === undefined);
  }

  // ── Held ledger transfer (to an identity). ───────────────────────────────
  {
    const {result, error} = await run(
      {ledger: [{$streams: {new: [{id: L2HOLD}]}}], streams: {[L2HOLD]: {to: RECIPIENT_IDENTITY, hold: heldBlock()}}},
      () => makeClient().send({chain: 'niles', to: RECIPIENT_IDENTITY, amount: '1'}),
    );
    check('held L2: succeeds', !error, String(error));
    check('held L2: settledOn ledger with an l2 hold', result?.settledOn === 'ledger' && result?.hold?.kind === 'l2' && result?.hold?.id === L2HOLD);
    const {result: direct} = await run(
      {ledger: [{$responses: [[{id: RECIPIENT_IDENTITY, partitions: {}}, {id: L2HOLD, hold: heldBlock()}]]}]},
      () => makeClient().transferOnLedger({chain: 'niles', to: RECIPIENT_IDENTITY, amount: '1'}),
    );
    check('transferOnLedger: hold read from an array $responses entry (id beside the block)', direct?.hold?.id === L2HOLD && direct?.hold?.kind === 'l2', JSON.stringify(direct));
  }

  // ── A proposal still wins, and is never mistaken for a hold. ─────────────
  {
    const {result} = await run(
      {
        ledger: [{$streams: {new: [{id: PRESIGN}]}}],
        streams: {[PRESIGN]: {requiresTreasury: true, umid: UMID, request: {}, expiresAt: FUTURE}},
      },
      () => makeClient().send({chain: 'niles', to: EXTERNAL_ADDRESS, amount: '1'}),
    );
    check('proposal: reported as before, no hold', result?.proposal?.id === PRESIGN && result?.hold === undefined);
  }

  // ── waitForTransfer. ─────────────────────────────────────────────────────
  {
    const client = makeClient();
    const streams: Record<string, unknown> = {[PRESIGN]: {toAddress: EXTERNAL_ADDRESS, hold: heldBlock()}};
    const cap = stub({ledger: [{$responses: [{hold: heldBlock({id: PRESIGN})}]}], streams, receipt: {success: true}});
    try {
      const sent = await client.send({chain: 'niles', to: EXTERNAL_ADDRESS, amount: '1'});
      let error: any;
      try {
        await client.waitForTransfer(sent.umid, {timeoutMs: 50, intervalMs: 5});
      } catch (e) {
        error = e;
      }
      check('waitForTransfer(held umid): WITHDRAWAL_HELD at once', error instanceof VarnirError && error.code === 'WITHDRAWAL_HELD', String(error));
      check('waitForTransfer: names the hold and its end', error?.holdId === PRESIGN && error?.holdUntil === FUTURE);
      check('waitForTransfer: never polled the receipt', !cap.gets.some((g) => g.includes('/receipt/')));

      // Sped up since: the re-read says released-early, so it polls as usual.
      streams[PRESIGN] = {toAddress: EXTERNAL_ADDRESS, hold: heldBlock({state: 'released-early'})};
      const receipt = await client.waitForTransfer(sent, {timeoutMs: 500, intervalMs: 5});
      check('waitForTransfer(released-early): polls and resolves the receipt', (receipt as any)?.success === true);

      // A released hold is final, so the client has forgotten it: a bare umid now just polls.
      const known = (client as unknown as {knownHolds: Map<string, unknown>}).knownHolds;
      check('waitForTransfer(released-early): the known hold is dropped', !known.has(sent.umid));

      // (The hold is passed in here: a hold is never cancelled after release on the ledger, this stub just reuses it.)
      streams[PRESIGN] = {toAddress: EXTERNAL_ADDRESS, hold: heldBlock({state: 'cancelled'})};
      let cancelled: any;
      try {
        await client.waitForTransfer(sent, {timeoutMs: 50, intervalMs: 5});
      } catch (e) {
        cancelled = e;
      }
      check('waitForTransfer(cancelled hold): rejects, does not poll', cancelled?.code === 'CONTRACT_REJECTED' && /cancelled/.test(cancelled?.message));
    } finally {
      cap.restore();
    }
    const plain = await run({receipt: {success: true}}, () => makeClient().waitForTransfer('9'.repeat(64), {timeoutMs: 500, intervalMs: 5}));
    check('waitForTransfer(unknown umid): unchanged - polls the receipt', (plain.result as any)?.success === true && plain.cap.gets.some((g) => g.includes('/receipt/')));
  }

  // ── The known-holds memory stays bounded. ────────────────────────────────
  {
    type Internals = {
      knownHolds: Map<string, {hold: {id: string}; at: number}>;
      knownHoldUmids: Map<string, string>;
      rememberHold(umid: string, hold: unknown, now?: number): void;
      forgetHold(holdId: string): void;
    };
    const holdOf = (id: string) => ({id, until: FUTURE, state: 'held', reason: 'new-address', emailed: null, kind: 'l1', attemptsLeft: 5});
    const hex = (n: number) => n.toString(16).padStart(64, '0');

    // A held umid passed as a bare string still refuses at once while held, and a cancelled one still rejects.
    {
      const client = makeClient();
      const inner = client as unknown as Internals;
      const streams: Record<string, unknown> = {[PRESIGN]: {toAddress: EXTERNAL_ADDRESS, hold: heldBlock({state: 'cancelled'})}};
      inner.rememberHold(UMID, holdOf(PRESIGN));
      const {error, cap} = await run({streams, receipt: {success: true}}, () => client.waitForTransfer(UMID, {timeoutMs: 50, intervalMs: 5}));
      check('knownHolds: a cancelled hold (bare umid) still rejects, without polling', error?.code === 'CONTRACT_REJECTED' && !cap.gets.some((g) => g.includes('/receipt/')));
      check('knownHolds: a cancelled entry is kept (a repeat wait still rejects at once)', inner.knownHolds.has(UMID));
      streams[PRESIGN] = {toAddress: EXTERNAL_ADDRESS, hold: heldBlock({state: 'released'})};
      const after = await run({streams, receipt: {success: true}}, () => client.waitForTransfer(UMID, {timeoutMs: 500, intervalMs: 5}));
      check('knownHolds: released (bare umid) resolves the receipt', (after.result as any)?.success === true, String(after.error));
      check('knownHolds: released removes both the entry and its reverse key', !inner.knownHolds.has(UMID) && !inner.knownHoldUmids.has(PRESIGN));
    }

    // Entries older than a hold lasts (24 h) are evicted on the next insert; younger ones stay.
    {
      const inner = makeClient() as unknown as Internals;
      const t0 = 1_000_000_000_000;
      inner.rememberHold(hex(1), holdOf(hex(101)), t0);
      inner.rememberHold(hex(2), holdOf(hex(102)), t0 + 60_000);
      inner.rememberHold(hex(3), holdOf(hex(103)), t0 + 24 * 3_600_000); // exactly 24 h after the first
      check('knownHolds: an entry 24 h old is evicted on insert', !inner.knownHolds.has(hex(1)) && !inner.knownHoldUmids.has(hex(101)));
      check('knownHolds: younger entries stay', inner.knownHolds.has(hex(2)) && inner.knownHolds.has(hex(3)) && inner.knownHolds.size === 2);
    }

    // A hard cap, oldest first.
    {
      const inner = makeClient() as unknown as Internals;
      const now = Date.now();
      for (let i = 0; i < 1_005; i++) inner.rememberHold(hex(i), holdOf(hex(10_000 + i)), now + i);
      check('knownHolds: capped at 1,000', inner.knownHolds.size === 1_000 && inner.knownHoldUmids.size === 1_000);
      check('knownHolds: the oldest five went first', [0, 1, 2, 3, 4].every((i) => !inner.knownHolds.has(hex(i))) && inner.knownHolds.has(hex(5)) && inner.knownHolds.has(hex(1_004)));
      // Re-remembering an existing umid refreshes it to newest rather than duplicating.
      inner.rememberHold(hex(5), holdOf(hex(10_005)), now + 2_000);
      inner.rememberHold(hex(2_000), holdOf(hex(12_000)), now + 2_001);
      check('knownHolds: a re-remembered umid moves to newest (not evicted next)', inner.knownHolds.has(hex(5)) && !inner.knownHolds.has(hex(6)) && inner.knownHolds.size === 1_000);
    }

    // forgetHold is a direct lookup through the reverse key, and still correct.
    {
      const inner = makeClient() as unknown as Internals;
      const now = Date.now();
      for (let i = 0; i < 1_000; i++) inner.rememberHold(hex(i), holdOf(hex(10_000 + i)), now);
      let iterated = false;
      const original = inner.knownHolds[Symbol.iterator];
      inner.knownHolds[Symbol.iterator] = function () {
        iterated = true;
        return original.call(this);
      } as typeof original;
      inner.forgetHold(hex(10_500));
      check('forgetHold: removes exactly that hold', !inner.knownHolds.has(hex(500)) && inner.knownHolds.size === 999 && !inner.knownHoldUmids.has(hex(10_500)));
      check('forgetHold: does not scan the map', !iterated);
      inner.forgetHold('0'.repeat(63) + 'z');
      check('forgetHold: an unknown hold is a no-op', inner.knownHolds.size === 999);
    }
  }

  // ── speedUpTransfer. ─────────────────────────────────────────────────────
  {
    const bad = await run({}, () => makeClient().speedUpTransfer(PRESIGN, 'ABC0'));
    check('speedUp: a malformed code is HOLD_CODE_INVALID, nothing sent', bad.error?.code === 'HOLD_CODE_INVALID' && bad.cap.sent.length === 0);

    // A second key on this identity (does not hash to it) at stake 0.
    const notOwner = await run(
      {streams: {[`${identity}:stream`]: {authorities: [{public: other.publicKeyHex.replace(/^[^:]*:/, ''), stake: 0}]}, [identity]: {_id: identity}}},
      () => makeClient({privateKeyHex: other.privateKeyHex}).speedUpTransfer(PRESIGN, CODE),
    );
    check('speedUp: a non-owner key is HOLD_OWNER_KEY_REQUIRED, nothing sent', notOwner.error?.code === 'HOLD_OWNER_KEY_REQUIRED' && notOwner.cap.sent.length === 0, String(notOwner.error));

    const ok = await run(
      {
        streams: {[PRESIGN]: {toAddress: EXTERNAL_ADDRESS, hold: heldBlock()}},
        ledger: [{$responses: [{hold: heldBlock({id: PRESIGN, state: 'released-early'})}]}],
      },
      () => makeClient().speedUpTransfer(PRESIGN, CODE),
    );
    check('speedUp: released', ok.result?.released === true && ok.result?.umid === UMID, String(ok.error));
    const tx = ok.cap.sent[0];
    check(
      'speedUp: $tx field order $contract,$namespace,$entry,$i,$o,$r,$expire',
      JSON.stringify(Object.keys(tx.$tx)) === JSON.stringify(['$contract', '$namespace', '$entry', '$i', '$o', '$r', '$expire']),
      JSON.stringify(Object.keys(tx.$tx)),
    );
    check('speedUp: $entry holdrelease', tx.$tx.$entry === 'holdrelease');
    check('speedUp: $i.owner = {$stream, code} with the code normalised', JSON.stringify(tx.$tx.$i) === JSON.stringify({owner: {$stream: identity, code: 'ABCDEFGHJKMNPQRS'}}));
    check('speedUp: $o.hold names the hold stream', JSON.stringify(tx.$tx.$o) === JSON.stringify({hold: {$stream: PRESIGN}}));
    check('speedUp: signed by this identity', verifyPayload(tx.$tx, tx.$sigs[identity], own.publicKeyHex));

    const wrong = await run(
      {
        streams: {[PRESIGN]: {toAddress: EXTERNAL_ADDRESS, hold: heldBlock()}},
        ledger: [{$responses: [{hold: heldBlock({id: PRESIGN, failedAttempts: 1})}]}],
      },
      () => makeClient().speedUpTransfer(PRESIGN, CODE),
    );
    check('speedUp: a wrong code resolves released:false with attempts left', wrong.result?.released === false && wrong.result?.attemptsLeft === 4, JSON.stringify(wrong.result));

    const locked = await run({streams: {[PRESIGN]: {toAddress: 'x', hold: heldBlock({failedAttempts: 5})}}}, () => makeClient().speedUpTransfer(PRESIGN, CODE));
    check('speedUp: 5 failures is HOLD_SPEEDUP_LOCKED, nothing sent', locked.error?.code === 'HOLD_SPEEDUP_LOCKED' && locked.cap.sent.length === 0);

    const gone = await run({streams: {[PRESIGN]: {toAddress: 'x', hold: heldBlock({state: 'cancelled'})}}}, () => makeClient().speedUpTransfer(PRESIGN, CODE));
    check('speedUp: a cancelled hold is HOLD_NOT_ACTIVE', gone.error?.code === 'HOLD_NOT_ACTIVE');

    const missing = await run({}, () => makeClient().speedUpTransfer(PRESIGN, CODE));
    check('speedUp: no such hold is NOT_FOUND', missing.error?.code === 'NOT_FOUND');

    // A ledger hold credits its recipient on release: $o.recipient names it.
    const l2 = await run(
      {
        streams: {[L2HOLD]: {sender: identity, to: RECIPIENT_IDENTITY, hold: heldBlock({id: L2HOLD, kind: 'l2'})}},
        ledger: [{$responses: [{hold: heldBlock({id: L2HOLD, kind: 'l2', state: 'released-early'})}]}],
      },
      () => makeClient().speedUpTransfer(L2HOLD, CODE),
    );
    check('speedUp (L2): released', l2.result?.released === true, String(l2.error));
    check(
      'speedUp (L2): $o = {hold, recipient}',
      JSON.stringify(l2.cap.sent[0]?.$tx.$o) === JSON.stringify({hold: {$stream: L2HOLD}, recipient: {$stream: RECIPIENT_IDENTITY}}),
      JSON.stringify(l2.cap.sent[0]?.$tx.$o),
    );

    // Decision D3: a hold still holding its tenancy fee names the payer's shard ($o.tenant); a settled one does not.
    const SHARD = '7'.repeat(64);
    const fee = (state: string) => ({state, tenantId: '1'.repeat(64), shard: SHARD, fee: '105', asset: 'sep:#native'});
    for (const [state, named] of [['held', true], ['paid', false]] as const) {
      const t = await run(
        {
          streams: {[L2HOLD]: {sender: identity, to: RECIPIENT_IDENTITY, hold: heldBlock({id: L2HOLD, kind: 'l2'}), tenantFee: fee(state)}},
          ledger: [{$responses: [{hold: heldBlock({id: L2HOLD, kind: 'l2', state: 'released-early'})}]}],
        },
        () => makeClient().speedUpTransfer(L2HOLD, CODE),
      );
      const want = {hold: {$stream: L2HOLD}, recipient: {$stream: RECIPIENT_IDENTITY}, ...(named ? {tenant: {$stream: SHARD}} : {})};
      check(`speedUp (L2, tenancy fee ${state}): $o`, JSON.stringify(t.cap.sent[0]?.$tx.$o) === JSON.stringify(want), JSON.stringify(t.cap.sent[0]?.$tx.$o));
    }

    // Review M2: a release naming $o.tenant writes the shard, so it enters at the tenancy's node (entry-node.ts), the
    // parent's for a sub-tenancy (the shard copy's parentId).
    const NODES = ['http://n1.invalid', 'http://n2.invalid', 'http://n3.invalid', 'http://n4.invalid'];
    const PARENT = '8'.repeat(64); // routes to n4: neither the first node nor the tenancy's own (n2)
    for (const [label, shardDoc, family] of [
      ['top-level tenancy', {kind: 'varnir.tenant.shard', tenantId: '1'.repeat(64)}, '1'.repeat(64)],
      ['sub-tenancy', {kind: 'varnir.tenant.shard', tenantId: '1'.repeat(64), copy: {parentId: PARENT}}, PARENT],
      // An upper-case parentId routes as its lower-case id ('b'... routes to n4: neither n1 nor the tenancy's n2).
      ['sub-tenancy, upper-case parentId', {kind: 'varnir.tenant.shard', tenantId: '1'.repeat(64), copy: {parentId: 'B'.repeat(64)}}, 'b'.repeat(64)],
    ] as const) {
      const t = await run(
        {
          streams: {[L2HOLD]: {sender: identity, to: RECIPIENT_IDENTITY, hold: heldBlock({id: L2HOLD, kind: 'l2'}), tenantFee: fee('held')}, [SHARD]: shardDoc},
          ledger: [{$responses: [{hold: heldBlock({id: L2HOLD, kind: 'l2', state: 'released-early'})}]}],
        },
        () => makeClient({ledgerNodes: NODES}).speedUpTransfer(L2HOLD, CODE),
      );
      const node = entryNodeOrder(NODES, tenantEntryLabel(family))[0]!;
      check(`speedUp (L2, ${label}): enters at the tenancy family's node`, t.cap.sentTo[0]?.startsWith(node) === true, `${t.cap.sentTo[0]} vs ${node} ${String(t.error)}`);
    }
  }

  // ── cancelHeldTransfer. ──────────────────────────────────────────────────
  {
    const ok = await run({streams: {[PRESIGN]: {toAddress: 'x', hold: heldBlock()}}}, () => makeClient().cancelHeldTransfer(PRESIGN));
    const tx = ok.cap.sent[0];
    check('cancel: returns the umid', ok.result?.umid === UMID, String(ok.error));
    check('cancel: $entry holdcancel, $i.owner is just the stream, $o.hold names it', tx?.$tx.$entry === 'holdcancel' && JSON.stringify(tx.$tx.$i) === JSON.stringify({owner: {$stream: identity}}) && JSON.stringify(tx.$tx.$o) === JSON.stringify({hold: {$stream: PRESIGN}}));
    check('cancel: field order', JSON.stringify(Object.keys(tx.$tx)) === JSON.stringify(['$contract', '$namespace', '$entry', '$i', '$o', '$r', '$expire']));
    const released = await run({streams: {[PRESIGN]: {toAddress: 'x', hold: heldBlock({until: PAST})}}}, () => makeClient().cancelHeldTransfer(PRESIGN));
    check('cancel: a hold past `until` is released, HOLD_NOT_ACTIVE', released.error?.code === 'HOLD_NOT_ACTIVE' && released.cap.sent.length === 0);
    const getHold = await run({streams: {[PRESIGN]: {toAddress: 'x', hold: heldBlock({until: PAST})}}}, () => makeClient().getTransferHold(PRESIGN));
    check('getTransferHold: past until reads as released', getHold.result?.state === 'released');

    // A held ledger payment of an invoice (payinvoice): the hold stream records `invoice: {id, wallet, key, tenantId}`
    // and the contract refuses the cancel unless it names that wallet as $o.wallet (ledgerInvoiceHoldVote).
    const INVOICE_WALLET = '9'.repeat(64);
    const invoiceHold = await run(
      {
        streams: {
          [L2HOLD]: {
            sender: identity,
            to: RECIPIENT_IDENTITY,
            invoice: {id: 'b'.repeat(64), wallet: INVOICE_WALLET, key: 'niles:#native:5', tenantId: null},
            hold: heldBlock({id: L2HOLD, kind: 'l2'}),
          },
        },
      },
      () => makeClient().cancelHeldTransfer(L2HOLD),
    );
    check(
      'cancel (held invoice payment): $o = {hold, wallet} with the invoice wallet off the hold stream',
      JSON.stringify(invoiceHold.cap.sent[0]?.$tx.$o) === JSON.stringify({hold: {$stream: L2HOLD}, wallet: {$stream: INVOICE_WALLET}}),
      JSON.stringify(invoiceHold.cap.sent[0]?.$tx.$o ?? String(invoiceHold.error)),
    );
    // speedUpTransfer of a held invoice payment: refused before anything is sent (no attempt used).
    const invoiceSpeedUp = await run(
      {
        streams: {
          [L2HOLD]: {
            sender: identity,
            to: RECIPIENT_IDENTITY,
            invoice: {id: 'b'.repeat(64), wallet: INVOICE_WALLET, key: 'niles:#native:5', tenantId: null},
            hold: heldBlock({id: L2HOLD, kind: 'l2'}),
          },
        },
      },
      () => makeClient().speedUpTransfer(L2HOLD, CODE),
    );
    check(
      'speedUp (held invoice payment): refused with VALIDATION, nothing sent',
      invoiceSpeedUp.error?.code === 'VALIDATION' && invoiceSpeedUp.cap.sent.length === 0,
      String(invoiceSpeedUp.error),
    );
    const plainL2 = await run(
      {streams: {[L2HOLD]: {sender: identity, to: RECIPIENT_IDENTITY, hold: heldBlock({id: L2HOLD, kind: 'l2'})}}},
      () => makeClient().cancelHeldTransfer(L2HOLD),
    );
    check(
      'cancel (plain ledger hold): $o is just the hold, no wallet',
      JSON.stringify(plainL2.cap.sent[0]?.$tx.$o) === JSON.stringify({hold: {$stream: L2HOLD}}),
      JSON.stringify(plainL2.cap.sent[0]?.$tx.$o ?? String(plainL2.error)),
    );
    check(
      'heldInvoiceWallet: only a non-empty string wallet on an object invoice',
      heldInvoiceWallet({invoice: {wallet: INVOICE_WALLET}}) === INVOICE_WALLET &&
        heldInvoiceWallet({invoice: {wallet: ''}}) === null &&
        heldInvoiceWallet({invoice: [INVOICE_WALLET]}) === null &&
        heldInvoiceWallet({}) === null &&
        heldInvoiceWallet(null) === null,
    );
  }

  // ── setWithdrawalHold. ───────────────────────────────────────────────────
  {
    const before = Date.now();
    const on = await run({}, () => makeClient().setWithdrawalHold(true));
    const tx = on.cap.sent[0];
    check('setWithdrawalHold(true): shape', tx?.$tx.$entry === 'holdconfig' && JSON.stringify(tx.$tx.$i) === JSON.stringify({owner: {$stream: identity, enabled: true}}));
    check('setWithdrawalHold(true): field order $contract,$namespace,$entry,$i,$r,$expire', JSON.stringify(Object.keys(tx.$tx)) === JSON.stringify(['$contract', '$namespace', '$entry', '$i', '$r', '$expire']));
    check('setWithdrawalHold(true): effective now', Date.parse(on.result!.effectiveAt) >= before - 1000 && Date.parse(on.result!.effectiveAt) <= Date.now() + 1000);

    const offAt = new Date(Date.now() + 24 * 3_600_000).toISOString();
    const off = await run({ledger: [{$responses: [{withdrawHold: {enabled: true, disableAt: offAt}}]}]}, () => makeClient().setWithdrawalHold(false));
    check('setWithdrawalHold(false): effectiveAt from the ledger', off.result?.effectiveAt === offAt, String(off.error));
    check('setWithdrawalHold(false): enabled:false sent', off.cap.sent[0]?.$tx.$i.owner.enabled === false);
    // Never turned on: the contract answers "off now", and that is what is reported.
    const nowIso = new Date().toISOString();
    const offNever = await run({ledger: [{$responses: [{withdrawHold: {enabled: false, disableAt: nowIso}, effectiveAt: nowIso}]}]}, () => makeClient().setWithdrawalHold(false));
    check('setWithdrawalHold(false) when never on: effective now', offNever.result?.effectiveAt === nowIso, String(offNever.error));

    const offEstimate = await run({streams: {[identity]: {_id: identity}}}, () => makeClient().setWithdrawalHold(false));
    const delta = Date.parse(offEstimate.result!.effectiveAt) - Date.now();
    check('setWithdrawalHold(false): no answer -> estimated 24h out', delta > 23.9 * 3_600_000 && delta <= 24 * 3_600_000 + 1000);

    const notOwner = await run(
      {streams: {[`${identity}:stream`]: {authorities: []}, [identity]: {_id: identity}}},
      () => makeClient({privateKeyHex: other.privateKeyHex}).setWithdrawalHold(false),
    );
    check('setWithdrawalHold(false) by a non-owner: HOLD_OWNER_KEY_REQUIRED, nothing sent', notOwner.error?.code === 'HOLD_OWNER_KEY_REQUIRED' && notOwner.cap.sent.length === 0);
    const onByOther = await run({}, () => makeClient({privateKeyHex: other.privateKeyHex}).setWithdrawalHold(true));
    check('setWithdrawalHold(true) by any key: sent (the ledger decides)', onByOther.cap.sent.length === 1 && !onByOther.error);
    const bad = await run({}, () => makeClient().setWithdrawalHold('no' as unknown as boolean));
    check('setWithdrawalHold: non-boolean is VALIDATION', bad.error?.code === 'VALIDATION' && bad.cap.sent.length === 0);
  }

  // ── learnKnownAddresses. ─────────────────────────────────────────────────
  {
    const ids = Array.from({length: 23}, (_, i) => i.toString(16).padStart(64, '0'));
    const umidList = ['1'.repeat(64), '2'.repeat(64)];
    const res = await run({ledger: [{$responses: [{added: 15}]}, {$responses: [{added: 3}]}]}, () =>
      makeClient().learnKnownAddresses([...ids, ids[0]!.toUpperCase()], {ledgerTransferUmids: umidList}),
    );
    check('learn: 25 unique items go in two batches of <= 20', res.cap.sent.length === 2, String(res.error));
    const [first, second] = res.cap.sent;
    check('learn: $entry holdlearn', first?.$tx.$entry === 'holdlearn');
    check('learn: first batch is 20 sign streams on $r sign0..sign19, no umids', Object.keys(first.$tx.$r).length === 20 && first.$tx.$r.sign0 === ids[0] && first.$tx.$r.sign19 === ids[19] && !('umids' in first.$tx.$i.owner));
    check('learn: second batch carries the last 3 sign streams and the umids on $i.owner.umids', Object.keys(second.$tx.$r).length === 3 && second.$tx.$r.sign0 === ids[20] && JSON.stringify(second.$tx.$i.owner.umids) === JSON.stringify(umidList));
    check('learn: field order $contract,$namespace,$entry,$i,$r,$expire', JSON.stringify(Object.keys(first.$tx)) === JSON.stringify(['$contract', '$namespace', '$entry', '$i', '$r', '$expire']));
    check('learn: added sums the ledger answers; umids listed', res.result?.added === 18 && res.result?.umids.length === 2 && res.result?.umid === res.result?.umids[1]);
    const bad = await run({}, () => makeClient().learnKnownAddresses(['nothex']));
    check('learn: a bad id is VALIDATION, nothing sent', bad.error?.code === 'VALIDATION' && bad.cap.sent.length === 0);
    const empty = await run({}, () => makeClient().learnKnownAddresses([]));
    check('learn: nothing to learn is VALIDATION', empty.error?.code === 'VALIDATION');
  }

  // ── Error codes. ─────────────────────────────────────────────────────────
  {
    const cases: [string, string][] = [
      ['WITHDRAWAL_HELD', 'WITHDRAWAL_HELD'],
      ['Withdrawal held until 2026-09-26T10:00:00.000Z', 'WITHDRAWAL_HELD'],
      ['HOLD_CODE_INVALID', 'HOLD_CODE_INVALID'],
      ['Invalid hold code', 'HOLD_CODE_INVALID'],
      ['HOLD_SPEEDUP_LOCKED', 'HOLD_SPEEDUP_LOCKED'],
      ['Speed-up locked: too many wrong codes', 'HOLD_SPEEDUP_LOCKED'],
      ['HOLD_OWNER_KEY_REQUIRED', 'HOLD_OWNER_KEY_REQUIRED'],
      ['Speed-up needs the owner key', 'HOLD_OWNER_KEY_REQUIRED'],
      ['HOLD_NOT_ACTIVE', 'HOLD_NOT_ACTIVE'],
      ['Hold already cancelled', 'HOLD_NOT_ACTIVE'],
      ['Hold is not active', 'HOLD_NOT_ACTIVE'],
      // Varnir.CryptoTransfer's own refusals, verbatim.
      ['WITHDRAWAL_HELD: withdrawal held until 2026-09-26T10:00:00.000Z', 'WITHDRAWAL_HELD'],
      ['WITHDRAWAL_HELD: transfer held until 2026-09-26T10:00:00.000Z', 'WITHDRAWAL_HELD'],
      ['HOLD_NOT_ACTIVE: hold was cancelled - this withdrawal will never be signed', 'HOLD_NOT_ACTIVE'],
      ['HOLD_NOT_ACTIVE: hold already cancelled', 'HOLD_NOT_ACTIVE'],
      ['HOLD_NOT_ACTIVE: hold already released', 'HOLD_NOT_ACTIVE'],
      ['HOLD_NOT_ACTIVE: hold already released - the withdrawal was signed', 'HOLD_NOT_ACTIVE'],
      ['HOLD_NOT_ACTIVE: hold already released - its 24 hours have run out', 'HOLD_NOT_ACTIVE'],
      ['HOLD_CODE_INVALID: invalid speed-up code', 'HOLD_CODE_INVALID'],
      ['HOLD_CODE_INVALID: no speed-up code has been issued for this hold', 'HOLD_CODE_INVALID'],
      ['HOLD_SPEEDUP_LOCKED: speed-up locked after 5 wrong codes', 'HOLD_SPEEDUP_LOCKED'],
      ['HOLD_OWNER_KEY_REQUIRED: speed-up needs the owner key', 'HOLD_OWNER_KEY_REQUIRED'],
      ['HOLD_OWNER_KEY_REQUIRED: turning the protection off needs the owner key', 'HOLD_OWNER_KEY_REQUIRED'],
      // Unchanged neighbours.
      ['Repeat override needs the owner key', 'NOT_OWNER'],
      ['Order already cancelled', 'ALREADY_SETTLED'],
      ['Part-Balance to low', 'INSUFFICIENT_BALANCE'],
    ];
    for (const [message, code] of cases) {
      const got = classifyRejectionMessage(message);
      check(`classify "${message}" -> ${code}`, got === code, got);
    }
    const e = new VarnirError('WITHDRAWAL_HELD', 'Withdrawal held until 2026-09-26T10:00:00.000Z');
    check('VarnirError(WITHDRAWAL_HELD) parses holdUntil from the message', e.holdUntil === '2026-09-26T10:00:00.000Z' && e.retryable === false);
    const c = new VarnirError('WITHDRAWAL_HELD', 'WITHDRAWAL_HELD: withdrawal held until 2026-09-26T10:00:00.000Z');
    check('VarnirError(WITHDRAWAL_HELD) parses holdUntil from the contract\'s refusal', c.holdUntil === '2026-09-26T10:00:00.000Z');
  }

  // ── Pure helpers. ────────────────────────────────────────────────────────
  {
    check('key: EVM address lower-cased, network canonical', withdrawalHoldKey('SEP', '0xAbC0000000000000000000000000000000000001') === 'sep:0xabc0000000000000000000000000000000000001');
    check('key: TRX-NILE and niles are one network; Tron kept exactly', withdrawalHoldKey('TRX-NILE', EXTERNAL_ADDRESS) === withdrawalHoldKey('niles', EXTERNAL_ADDRESS) && withdrawalHoldKey('niles', EXTERNAL_ADDRESS) === `niles:${EXTERNAL_ADDRESS}`);
    check('key: ledger recipients', ledgerHoldKey(RECIPIENT_IDENTITY.toUpperCase()) === `ledger:${RECIPIENT_IDENTITY}`);
    check('code: normalised like a recovery code', normaliseHoldCode(' abcd-efgh jkmn-pqrs ') === 'ABCDEFGHJKMNPQRS' && isPlausibleHoldCode('abcd-efgh-jkmn-pqrs'));
    check('code: 0/1/I/L/O and wrong lengths refused', !isPlausibleHoldCode('ABCDEFGHJKMNPQR0') && !isPlausibleHoldCode('ABCDEFGHJKMNPQR'));
    check('parse: no until -> null; no id -> null', parseTransferHold({state: 'held'}, {id: 'x'}) === null && parseTransferHold({until: FUTURE}, {}) === null);
    check('parse: an unknown state fails safe to held', parseTransferHold({until: FUTURE, state: 'weird'}, {id: 'x'})?.state === 'held');
    check('parse: the ledger records only a sent email - no sentAt reads as unknown (null)', parseTransferHold({until: FUTURE, noEmail: true}, {id: 'x'})?.emailed === null);
    check('parse: an elapsed ledger release (state released) reads as released', parseTransferHold({until: PAST, state: 'released', kind: 'l2'}, {id: 'x'})?.state === 'released');
    check('responses: nothing hold-shaped -> null', holdFromResponses([{layer2: []}, 'confirmed', null], 'l1') === null && holdFromResponses(undefined, 'l1') === null);

    const absent = readWithdrawalHoldSetting({_id: identity});
    check('setting: absent reads as off, unconfigured', !absent.enabled && !absent.configured && absent.disableAt === null);
    const learnedOnly = readWithdrawalHoldSetting({withdrawHold: {known: {a: {at: PAST}}}});
    check('setting: a block holdlearn wrote alone is still off', !learnedOnly.enabled && learnedOnly.configured);
    const on = readWithdrawalHoldSetting({withdrawHold: {enabled: true, known: {}}});
    check('setting: turned on reads as on', on.enabled && on.disableAt === null);
    const pending = readWithdrawalHoldSetting({withdrawHold: {enabled: true, disableAt: FUTURE, known: {}}});
    check('setting: a future disableAt is on, with the turn-off pending', pending.enabled && pending.disableAt === FUTURE);
    const done = readWithdrawalHoldSetting({withdrawHold: {enabled: false, disableAt: PAST, known: {}}});
    check('setting: a passed disableAt is off', !done.enabled && done.disableAt === null);
    const known = readWithdrawalHoldSetting({withdrawHold: {enabled: true, known: {a: {at: PAST}, b: {at: PAST, until: FUTURE}, c: {at: PAST, until: PAST}}}});
    check('setting: pending known entries are not known yet', JSON.stringify(known.known) === JSON.stringify(['a', 'c']));
  }

  if (failed > 0) {
    console.error(`\n${failed} check(s) failed`);
    process.exit(1);
  }
  console.log('\nAll withdrawal-hold checks passed');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
