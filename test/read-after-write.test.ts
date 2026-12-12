/**
 * Read-after-write: a send's created streams are read until they are visible.
 *
 * Under Activeledger v5's P2P transport a commit's reply can arrive before
 * every peer has written it, and the gateway the SDK reads may be one of the
 * lagging peers (the audit in the Activeledger v5 testnet notes §4.2
 * #1). A treasury proposal is only visible by reading the stream the
 * transaction created, so a not-found first read used to report a held send
 * as an ordinary completed transfer. These tests simulate that lag, including
 * several created streams and a gateway failover between two reads.
 */
import {VarnirClient} from '../src/varnir-client';
import {VarnirError} from '../src/errors';

let failed = 0;
function check(behaviour: string, ok: boolean, detail?: string) {
  if (ok) console.log(`✔️  PASS  ${behaviour}`);
  else {
    failed++;
    console.error(`❌ FAIL  ${behaviour}${detail ? ` - ${detail}` : ''}`);
  }
}

// Same six-read schedule, shortened: the count is what is under test.
(VarnirClient as unknown as {createdStreamRetryDelaysMs: number[]}).createdStreamRetryDelaysMs = [1, 1, 1, 1, 1];

const own = VarnirClient.generateKey();
const identity = VarnirClient.computeIdentity(own.publicKeyHex);
const RECIPIENT = 'f'.repeat(64);
const PROPOSAL = 'p'.repeat(64);
const PRESIGN = 'c'.repeat(64);
const FEE = 'e'.repeat(64);
const GATEWAYS = ['http://gate1.invalid', 'http://gate2.invalid'];

const PROPOSAL_DOC = {
  requiresTreasury: true, umid: 'u-1',
  request: {network: 'TRX-NILE', token: '#native', amount: '1500000', to: RECIPIENT},
  approved: null,
};

/** One scripted answer to a stream read: a doc, a lagging node's not-found body, or a dead gateway. */
type Answer = Record<string, unknown> | 'notFound' | 'transport';

/**
 * A ledger that commits one transaction creating `created`, and gateways that
 * answer each stream's reads from its own queue, in order, whichever gateway
 * is asked. A 'transport' answer makes that gateway throw, so gatewayGet
 * fails over to the next one, which takes the next answer.
 */
function ledger(created: string[], answers: Record<string, Answer[]>) {
  const sent: any[] = [];
  const reads: Array<{gateway: string; id: string}> = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (url: string, init?: {body?: string}) => {
    const target = String(url);
    if (init?.body !== undefined && String(init.body).includes('$tx')) {
      sent.push(JSON.parse(String(init.body)));
      return {
        ok: true, status: 200,
        json: async () => ({$umid: 'u-1', $summary: {commit: 1}, $streams: {new: created.map((id) => ({id}))}}),
      };
    }
    const match = /^(http:\/\/[^/]+)\/console\/stream\/([^/?]+)$/.exec(target);
    if (match) {
      const [, gateway, id] = match;
      reads.push({gateway: gateway!, id: id!});
      const queue = answers[id!] ?? [];
      const answer = queue.length > 1 ? queue.shift()! : queue[0] ?? 'notFound';
      if (answer === 'transport') throw new Error('connect ECONNREFUSED (simulated)');
      const body = JSON.stringify(answer === 'notFound' ? {error: 'Stream not found'} : answer);
      return {ok: true, status: 200, text: async () => body, json: async () => JSON.parse(body)};
    }
    const empty = JSON.stringify({tokens: {}});
    return {ok: true, status: 200, text: async () => empty, json: async () => JSON.parse(empty)};
  }) as unknown as typeof globalThis.fetch;
  return {sent, reads, restore: () => { globalThis.fetch = original; }};
}

async function transfer(created: string[], answers: Record<string, Answer[]>) {
  const client = new VarnirClient({
    network: 'testnet', identity, privateKeyHex: own.privateKeyHex,
    endpoints: {gateways: GATEWAYS, ledgerNodes: ['http://node.invalid'], apiBaseUrl: 'http://api.invalid'},
  });
  const cap = ledger(created, answers);
  let result: Awaited<ReturnType<VarnirClient['transferOnLedger']>> | undefined;
  let error: unknown;
  try {
    result = await client.transferOnLedger({to: RECIPIENT, chain: 'niles', amount: '1.5'});
  } catch (err) {
    error = err;
  } finally {
    cap.restore();
  }
  const readsOf = (id: string) => cap.reads.filter((r) => r.id === id).length;
  return {result, error, cap, readsOf};
}

(async () => {
  {
    const {result, error, cap, readsOf} = await transfer([PROPOSAL], {[PROPOSAL]: ['notFound', 'notFound', PROPOSAL_DOC]});
    check('a proposal behind two lagging reads does not throw', error === undefined, String(error));
    check('it is still reported as a proposal', result?.proposal?.id === PROPOSAL, JSON.stringify(result));
    check('it re-read the created stream until it was visible', readsOf(PROPOSAL) === 3, `${readsOf(PROPOSAL)} reads`);
    check('exactly one transaction was sent', cap.sent.length === 1);
  }

  {
    const {result, error, cap, readsOf} = await transfer([PROPOSAL], {[PROPOSAL]: ['notFound']});
    check('a created stream that never appears is not reported as a completed transfer', result === undefined, JSON.stringify(result));
    check('it throws OUTCOME_UNKNOWN', error instanceof VarnirError && error.code === 'OUTCOME_UNKNOWN', String(error));
    check('it carries the committed umid', error instanceof VarnirError && error.committedUmid === 'u-1');
    check('it is not blindly retryable', error instanceof VarnirError && error.retryable === false);
    check(
      'the message says the transaction committed and not to resend',
      error instanceof Error && /u-1 COMMITTED/.test(error.message) && /Do NOT resend/.test(error.message),
      String(error),
    );
    check('six reads (bounded) before giving up', readsOf(PROPOSAL) === 6, `${readsOf(PROPOSAL)} reads`);
    check('exactly one transaction was sent - never a resend', cap.sent.length === 1);
  }

  {
    // Several created streams: EACH is read until visible, not only the first.
    const {result, error, readsOf} = await transfer([PRESIGN, FEE], {[PRESIGN]: [{_id: PRESIGN}], [FEE]: ['notFound', 'notFound', {_id: FEE}]});
    check('several streams, the second lagging: settles', error === undefined && result !== undefined && !result.proposal, String(error));
    check('several streams: the lagging second stream was re-read', readsOf(PRESIGN) === 1 && readsOf(FEE) === 3, `${readsOf(PRESIGN)}/${readsOf(FEE)}`);
  }

  {
    const {error} = await transfer([PRESIGN, FEE], {[PRESIGN]: [{_id: PRESIGN}], [FEE]: ['notFound']});
    check(
      'several streams, the second never visible: OUTCOME_UNKNOWN (a visible first stream proves nothing about the second)',
      error instanceof VarnirError && error.code === 'OUTCOME_UNKNOWN',
      String(error),
    );
  }

  {
    // Failover between reads: gate1 serves the first stream, then dies; gate2
    // has not written the commit yet. Reading only the first stream "until
    // visible" would miss the proposal on gate2 - so every stream retries.
    const {result, cap, readsOf} = await transfer(
      [PRESIGN, PROPOSAL],
      {[PRESIGN]: [{_id: PRESIGN}], [PROPOSAL]: ['transport', 'notFound', 'transport', PROPOSAL_DOC]},
    );
    check('a gateway failover between reads still finds the proposal', result?.proposal?.id === PROPOSAL, JSON.stringify(result));
    const proposalGateways = cap.reads.filter((r) => r.id === PROPOSAL).map((r) => r.gateway);
    check(
      'the proposal reads went gate1 (dead) -> gate2 (lagging), then again',
      JSON.stringify(proposalGateways) === JSON.stringify([GATEWAYS[0], GATEWAYS[1], GATEWAYS[0], GATEWAYS[1]]),
      JSON.stringify(proposalGateways),
    );
    check('failover: four proposal reads across two attempts', readsOf(PROPOSAL) === 4);
  }

  {
    // The L1 send path shares inspectCreated.
    const client = new VarnirClient({
      network: 'testnet', identity, privateKeyHex: own.privateKeyHex,
      endpoints: {gateways: GATEWAYS, ledgerNodes: ['http://node.invalid'], apiBaseUrl: 'http://api.invalid'},
    });
    const cap = ledger([PROPOSAL], {[PROPOSAL]: ['notFound', PROPOSAL_DOC]});
    let result;
    let threw = '';
    try {
      result = await client.send({chain: 'niles', to: 'TLyqzVGLV1srkB7dToTAEqgDSfPtXRJZYH', amount: '1.5', settlement: 'l1'});
    } catch (err) {
      threw = String(err);
    } finally {
      cap.restore();
    }
    check('an L1 send held for co-sign behind a lagging read is reported as a proposal', !!result?.proposal, threw || JSON.stringify(result));
  }

  if (failed) {
    console.error(`\n${failed} check(s) failed`);
    process.exit(1);
  }
  console.log('\nAll read-after-write checks passed');
})();
