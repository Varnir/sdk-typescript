/**
 * Authority expiry through the SDK (Activeledger 4.8.0+).
 *
 * Three things are pinned here:
 *
 *  1. `AddKeyOptions.expire` reaches the wire on `$i.owner.add.expire`, and
 *     nothing is written when no lifetime was asked for.
 *  2. `listLedgerKeys()` surfaces `expire` and a computed `isExpired`.
 *  3. THE CONVENTION COLLISION. An authority with NO `expire` reads as NOT
 *     expired - the ledger engine's own fail-OPEN rule. That is the exact
 *     opposite of `TransferProposal.isExpired`, where a missing `expiresAt`
 *     reads as ALREADY expired (fail closed, guarding a pre-authorised
 *     payment). Both are correct where they are, both now live in
 *     varnir-client.ts, and swapping either onto the other is the worst kind
 *     of failure: a security control that silently reports "fine".
 *
 * Same shape as add-key.test.ts and ledger-keys-enriched.test.ts.
 */
import {VarnirClient} from '../src/varnir-client';
import {VarnirError} from '../src/errors';

let failed = 0;
function check(behaviour: string, ok: boolean, detail?: string) {
  if (ok) {
    console.log(`✔️  PASS  ${behaviour}`);
  } else {
    failed++;
    console.error(`❌ FAIL  ${behaviour}${detail ? ` - ${detail}` : ''}`);
  }
}

const IDENTITY = 'a'.repeat(64);
const KEYS_CONTRACT = 'c'.repeat(64);
/** The onboarding key this identity was derived from, so computeIdentity(it) === IDENTITY. */
const OWNER_PUBLIC = VarnirClient.generateKey().publicKeyHex;
const FUTURE = '2099-01-01T00:00:00Z';
const PAST = '2000-01-01T00:00:00Z';

let sent: {$tx: {$contract: string; $i: {owner: Record<string, any>}}; $sigs: Record<string, string>};

/**
 * A client whose ledger submits are captured and whose gateway reads answer
 * with `authorities`. addKey only reads the gateway when a lifetime was asked
 * for, so `authorities` is what the last-permanent-key check sees.
 */
function client(authorities: unknown[] = [{public: OWNER_PUBLIC, type: 'secp256k1', stake: 100, hash: 'H_OWNER'}]) {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (init?.method === 'POST') {
      sent = JSON.parse(String(init.body));
      return new Response(
        JSON.stringify({$umid: 'u', $summary: {total: 4, vote: 4, commit: 1}, $streams: {new: [], updated: []}}),
        {status: 200, headers: {'content-type': 'application/json'}},
      );
    }
    const body = url.endsWith('%3Astream') || url.endsWith(':stream') ? {authorities} : {restrictions: {}};
    return new Response(JSON.stringify(body), {status: 200, headers: {'content-type': 'application/json'}});
  }) as typeof fetch;
  return new VarnirClient({
    network: 'testnet',
    identity: VarnirClient.computeIdentity(OWNER_PUBLIC),
    privateKeyHex: '1'.repeat(64),
    endpoints: {
      ledgerNodes: ['http://node.invalid'],
      gateways: ['http://g.invalid'],
      contracts: {keys: KEYS_CONTRACT},
    },
  });
}

async function rejection(fn: () => Promise<unknown>): Promise<unknown> {
  try {
    await fn();
    return null;
  } catch (e) {
    return e;
  }
}

async function main() {
  const original = globalThis.fetch;
  try {
    // ------------------------------------------------------------ passthrough

    await client().addKey({publicKeyHex: 'bb', role: 'proposer', expire: FUTURE});
    check('expire travels on $i.owner.add', sent.$tx.$i.owner.add.expire === FUTURE, JSON.stringify(sent.$tx.$i.owner.add));
    check('the key itself is unchanged alongside it', sent.$tx.$i.owner.add.public === 'bb' && sent.$tx.$i.owner.add.type === 'secp256k1');

    await client().addKey({publicKeyHex: 'bb', role: 'dual', expire: FUTURE, approvalThreshold: '0'});
    check('a confirming key can carry a lifetime too', sent.$tx.$i.owner.add.expire === FUTURE);
    check('and still arms approval', sent.$tx.$i.owner.treasury === '0');

    await client().addKey({publicKeyHex: 'bb', role: 'offledger', expire: FUTURE, scopes: ['invoices:create']});
    check('an offledger key can carry a lifetime', sent.$tx.$i.owner.add.expire === FUTURE);

    await client().addKey({publicKeyHex: 'bb', role: 'proposer'});
    check(
      'NO expire asked for sends NO expire field at all (never expires)',
      !('expire' in sent.$tx.$i.owner.add),
      JSON.stringify(sent.$tx.$i.owner.add),
    );

    // --------------------------------------------------- client-side refusals

    const zoneless = await rejection(() =>
      client().addKey({publicKeyHex: 'bb', role: 'proposer', expire: '2099-01-01T00:00:00'}),
    );
    check(
      'an ISO instant with no zone is refused as VALIDATION (it would parse as node-local time)',
      zoneless instanceof VarnirError && zoneless.code === 'VALIDATION',
      String(zoneless),
    );

    const garbage = await rejection(() => client().addKey({publicKeyHex: 'bb', role: 'proposer', expire: 'soon'}));
    check(
      'an unparseable expire is refused as VALIDATION',
      garbage instanceof VarnirError && garbage.code === 'VALIDATION',
      String(garbage),
    );

    const ttl = await rejection(() =>
      client().addKey({publicKeyHex: 'bb', role: 'proposer', expire: 86400000 as unknown as string}),
    );
    check(
      'a TTL-shaped number is refused - expire is a deadline, not a duration',
      ttl instanceof VarnirError && ttl.code === 'VALIDATION',
      String(ttl),
    );

    const past = await rejection(() => client().addKey({publicKeyHex: 'bb', role: 'proposer', expire: PAST}));
    check(
      'an already-past expire is refused as VALIDATION',
      past instanceof VarnirError && past.code === 'VALIDATION' && past.message.includes('past'),
      String(past),
    );

    const owner = await rejection(() =>
      client().addKey({publicKeyHex: OWNER_PUBLIC, role: 'proposer', expire: FUTURE}),
    );
    check(
      "the identity's own owner key cannot be given an expiry",
      owner instanceof VarnirError && owner.code === 'VALIDATION' && owner.message.includes('owner key'),
      String(owner),
    );

    // Without a lifetime it is refused too: adding a key that is already
    // attached REPLACES it.
    const readded = await rejection(() => client().addKey({publicKeyHex: OWNER_PUBLIC, role: 'proposer'}));
    check(
      'the owner key with no expire is refused as well',
      readded instanceof VarnirError && readded.code === 'VALIDATION' && readded.message.includes('owner key'),
      String(readded),
    );

    // Every authority already carries an expire, so giving this new key one
    // too would leave the identity with nothing permanent. A far-future date
    // on the others does NOT make them permanent.
    const lockout = await rejection(() =>
      client([
        {public: OWNER_PUBLIC, type: 'secp256k1', stake: 100, hash: 'H_OWNER', expire: FUTURE},
        {public: 'otherpub', type: 'secp256k1', stake: 0, hash: 'H_OTHER', expire: FUTURE},
      ]).addKey({publicKeyHex: 'bb', role: 'proposer', expire: FUTURE}),
    );
    check(
      'the last key with no expiry cannot be given one (far-future dates do not count as permanent)',
      lockout instanceof VarnirError && lockout.code === 'VALIDATION' && lockout.message.includes('lock the identity out'),
      String(lockout),
    );

    // A read that told us nothing must not be read as a lockout: the contract
    // makes this check authoritatively anyway.
    await client([]).addKey({publicKeyHex: 'bb', role: 'proposer', expire: FUTURE});
    check('an empty authority read fails OPEN and still submits', sent.$tx.$i.owner.add.expire === FUTURE);

    // ----------------------------------------------------- listLedgerKeys read

    const keys = await client([
      {public: OWNER_PUBLIC, type: 'secp256k1', stake: 100, hash: 'H_OWNER'},
      {public: 'liveexp', type: 'secp256k1', stake: 0, label: 'secondary', hash: 'H_LIVE', expire: FUTURE},
      {public: 'deadexp', type: 'secp256k1', stake: 0, label: 'secondary', hash: 'H_DEAD', expire: PAST},
      {public: 'junkexp', type: 'secp256k1', stake: 0, label: 'secondary', hash: 'H_JUNK', expire: 'not-a-date'},
    ]).listLedgerKeys();

    const ownerKey = keys.find((k) => k.isOwner)!;
    check('an authority with no expire surfaces expire: null', ownerKey.expire === null, JSON.stringify(ownerKey.expire));
    // THE CONVENTION GUARD. If this ever flips, every pre-4.8.0 key on the
    // network reads as dead and the whole feature looks like it does nothing.
    check(
      'CONVENTION: an authority with NO expire reads as NOT expired (engine fails open)',
      ownerKey.isExpired === false,
      JSON.stringify(ownerKey),
    );

    const live = keys.find((k) => k.publicKey === 'liveexp')!;
    check('a future expire is surfaced verbatim', live.expire === FUTURE);
    check('a future expire reads as not expired', live.isExpired === false);

    const dead = keys.find((k) => k.publicKey === 'deadexp')!;
    check('a past expire reads as expired', dead.isExpired === true, JSON.stringify(dead));
    check('a lapsed key keeps its role and stake', dead.role === 'proposer' && dead.stake === 0);

    const junk = keys.find((k) => k.publicKey === 'junkexp')!;
    check(
      'an unparseable expire fails OPEN, matching the engine (NaN loses every comparison)',
      junk.isExpired === false && junk.expire === 'not-a-date',
      JSON.stringify(junk),
    );

    // The other half of the collision, asserted side by side and through the
    // real read path, so the two rules can never be "reconciled" by fixing
    // one of them. A proposal document carrying NO expiresAt at all.
    const proposalClient = client();
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({requiresTreasury: true, umid: 'u1', request: {}}), {
        status: 200,
        headers: {'content-type': 'application/json'},
      })) as typeof fetch;
    const proposal = await proposalClient.getTransferProposal('f'.repeat(64));
    check(
      'CONTRAST: a proposal with no expiresAt reads as EXPIRED (fail CLOSED) in the same SDK',
      proposal !== null && proposal.expiresAt === null && proposal.isExpired === true,
      JSON.stringify(proposal),
    );
  } finally {
    globalThis.fetch = original;
  }

  if (failed > 0) {
    console.error(`\n${failed} check(s) failed.`);
    process.exit(1);
  } else {
    console.log('\nAll checks passed.');
  }
}

main();
