/**
 * What leaveTenant actually puts on the wire: Varnir.Tenants `leave` with this
 * identity's own stream as the ONLY input (the contract refuses any other $i
 * or $o, so nothing shared is locked), signed by its own key, and `$r.tenant`
 * only when the caller names the tenant. And how it answers: the ledger's
 * "nothing to leave" is the already-left outcome (a resend after a lost
 * reply), any other refusal is a LedgerRejection. membershipMasterOf reads
 * the master id `m` off a record.
 */
import {VarnirClient} from '../src/varnir-client';
import {VarnirError} from '../src/errors';
import {LedgerRejection} from '../src/send-to-any-node';
import {membershipMasterOf} from '../src/index';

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
const TENANTS = 'c'.repeat(64);
const TENANT = 'd'.repeat(64);
let sent: {$tx: Record<string, any>; $sigs: Record<string, string>} | undefined;

/** A client whose node answers `reply` (a commit by default). */
function client(tenants: string | null = TENANTS, reply: Record<string, unknown> = {$umid: 'u-leave', $summary: {total: 4, vote: 4, commit: 1}, $streams: {new: [], updated: []}}) {
  sent = undefined;
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    sent = JSON.parse(String(init?.body));
    return new Response(JSON.stringify(reply), {status: 200, headers: {'content-type': 'application/json'}});
  }) as typeof fetch;
  return new VarnirClient({
    network: 'testnet',
    identity: IDENTITY,
    privateKeyHex: '1'.repeat(64),
    endpoints: {ledgerNodes: ['http://node.invalid'], contracts: {tenants: tenants ?? undefined}},
  });
}
const refusal = (error: string) => ({$umid: 'u-refused', $summary: {total: 4, vote: 0, commit: 0, errors: [error]}, $streams: {new: [], updated: []}});

async function rejects(p: Promise<unknown>): Promise<unknown> {
  try {
    await p;
  } catch (e) {
    return e;
  }
  return undefined;
}

async function main() {
  const original = globalThis.fetch;
  try {
    const out = await client().leaveTenant();
    check('resolves {umid, alreadyLeft: false} on a commit', out.umid === 'u-leave' && out.alreadyLeft === false);
    check('targets Varnir.Tenants', String(sent?.$tx.$contract).startsWith(TENANTS));
    check('the entry is leave', sent?.$tx.$entry === 'leave');
    check('the only input is this identity as $i.owner', JSON.stringify(sent?.$tx.$i) === JSON.stringify({owner: {$stream: IDENTITY}}));
    check('there is no $o (nothing else is written or locked)', sent?.$tx.$o === undefined);
    check('no $r.tenant unless named', JSON.stringify(sent?.$tx.$r) === '{}');
    check('carries a $expire inside the signed bytes', Number.isSafeInteger(sent?.$tx.$expire));
    check('signed for the identity stream only', JSON.stringify(Object.keys(sent?.$sigs ?? {})) === JSON.stringify([IDENTITY]));

    await client().leaveTenant({tenantId: TENANT});
    check('a named tenant goes in $r.tenant (read-only)', JSON.stringify(sent?.$tx.$r) === JSON.stringify({tenant: TENANT}));

    // A resend after a lost reply: the first leave committed, the ledger now has nothing to clear.
    const again = await client(TENANTS, refusal('Tenants - this user holds no membership record: there is nothing to leave')).leaveTenant();
    check('"nothing to leave" resolves {umid: null, alreadyLeft: true}', again.umid === null && again.alreadyLeft === true);

    // Any other refusal throws, as other SDK methods do.
    const other = await rejects(client(TENANTS, refusal('Tenants - this user holds no membership record of this tenant')).leaveTenant({tenantId: TENANT}));
    check('another tenant\'s record is a LedgerRejection, not already-left', other instanceof LedgerRejection && (other as VarnirError).code === 'CONTRACT_REJECTED', String(other));
    const recovered = await rejects(client(TENANTS, refusal(`Identity recovered - new identity is ${'e'.repeat(64)}; your keys are still valid`)).leaveTenant());
    check('a recovered identity is IDENTITY_RECOVERED', recovered instanceof VarnirError && recovered.code === 'IDENTITY_RECOVERED' && recovered.newIdentity === 'e'.repeat(64));
    const unsigned = await rejects(client(TENANTS, refusal('Tenants - the user must sign the leave with exactly one of its own stake-100 owner keys')).leaveTenant());
    check('a key refusal throws', unsigned instanceof LedgerRejection);

    // Input checks: VALIDATION before anything is sent.
    for (const [what, opts] of [['a malformed tenantId', {tenantId: 'not-hex'}], ['an upper-case tenantId', {tenantId: TENANT.toUpperCase()}], ['this identity as the tenant', {tenantId: IDENTITY}], ['an unknown option', {tenant: TENANT}], ['a non-string tenantId', {tenantId: 5}]] as const) {
      const err = await rejects(client().leaveTenant(opts as {tenantId?: string}));
      check(`${what} is a VALIDATION error, nothing sent`, err instanceof VarnirError && err.code === 'VALIDATION' && sent === undefined, String(err));
    }
    const noContract = await rejects(client(null).leaveTenant());
    check('an unconfigured Tenants contract is VALIDATION naming what to set, nothing sent',
      noContract instanceof VarnirError && noContract.code === 'VALIDATION' && /endpoints\.contracts\.tenants/.test(noContract.message) && sent === undefined, String(noContract));

    // membershipMasterOf: the master id a record names, or null.
    check('membershipMasterOf reads m', membershipMasterOf({h: '9'.repeat(64), issued: 1, expires: 2, m: TENANT}) === TENANT);
    check('membershipMasterOf: an older record without m is null', membershipMasterOf({h: '9'.repeat(64), issued: 1, expires: 2}) === null);
    check('membershipMasterOf: malformed or absent is null', [null, undefined, 'x', [], {m: 'nope'}, {m: TENANT.toUpperCase()}].every((v) => membershipMasterOf(v) === null));
  } finally {
    globalThis.fetch = original;
  }
  if (failed) {
    console.error(`\n${failed} check(s) failed`);
    process.exit(1);
  }
}

main();
