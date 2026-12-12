/**
 * The repeat-payment guard's client half: the refusal is a typed
 * REPEAT_PAYMENT carrying the prior umid and time, the override/ref
 * refusals land in the right buckets, and ref/repeat reach the wire in a
 * fixed position without changing any existing call's bytes.
 */
import {classifyRejectionMessage, parseRepeatRefusal, VarnirError} from '../src/errors';
import {LedgerRejection} from '../src/send-to-any-node';
import {VarnirClient, publicKeyForPrivateKey} from '../src/varnir-client';

let failed = 0;
function check(behaviour: string, ok: boolean, detail?: string) {
  if (ok) console.log(`✔️  PASS  ${behaviour}`);
  else {
    failed++;
    console.error(`❌ FAIL  ${behaviour}${detail ? ` - ${detail}` : ''}`);
  }
}

const UMID = 'f'.repeat(64);
const MSG = `Repeat payment: identical to ${UMID} at 2026-09-25T10:00:00.000Z. Send again with repeat:true if intended.`;

check('refusal classifies as REPEAT_PAYMENT', classifyRejectionMessage(MSG) === 'REPEAT_PAYMENT');
check('wrapped by the engine, still REPEAT_PAYMENT', classifyRejectionMessage(`Varnir.CryptoTransfer vote: ${MSG}`) === 'REPEAT_PAYMENT');
check('parse pulls umid and time', JSON.stringify(parseRepeatRefusal(MSG)) === JSON.stringify({priorUmid: UMID, priorAt: '2026-09-25T10:00:00.000Z'}));
check('parse of anything else is null', parseRepeatRefusal('Part-Balance to low : 0 < 1') === null);
const rejection = new LedgerRejection(MSG);
check('LedgerRejection carries priorUmid', rejection.priorUmid === UMID);
check('LedgerRejection carries priorAt', rejection.priorAt === '2026-09-25T10:00:00.000Z');
check('REPEAT_PAYMENT is not blindly retryable', rejection.retryable === false);
check('other errors carry no prior fields', new VarnirError('CONTRACT_REJECTED', 'x').priorUmid === undefined);
check('owner-only override refusal is NOT_OWNER', classifyRejectionMessage('Repeat override needs the owner key') === 'NOT_OWNER');
check('bad repeat flag is VALIDATION', classifyRejectionMessage('Invalid repeat flag') === 'VALIDATION');
check('bad ref is VALIDATION', classifyRejectionMessage('Invalid payment ref') === 'VALIDATION');

// Wire bytes: capture what transferOnLedger / send(l1) sign.
const OTHER = '9a1d4c0f7b23e8d6a5c4b3920e1f8d7c6b5a49382716f0e9d8c7b6a5948372f1';
const KEY = '0xe01fea8a48e2854fdd0255c12b1d704967d9401f11c3f4980006ced8977574dc';
const posted: any[] = [];
(globalThis as any).fetch = async (_url: string, init?: {body?: string}) => {
  if (init?.body) posted.push(JSON.parse(init.body));
  return new Response(JSON.stringify({$umid: 'u', $summary: {commit: 1}, $streams: {new: []}}), {status: 200});
};

async function ownerKeys(call: () => Promise<unknown>): Promise<string[]> {
  posted.length = 0;
  await call().catch(() => undefined);
  const tx = posted.find((b) => b?.$tx?.$i?.owner);
  return tx ? Object.keys(tx.$tx.$i.owner) : [];
}

const identity = VarnirClient.computeIdentity(publicKeyForPrivateKey(KEY));
const client = new VarnirClient({network: 'testnet', identity, privateKeyHex: KEY});
(client as any).assertWithinAvailable = async () => undefined;

const plain = await ownerKeys(() => client.transferOnLedger({to: OTHER, chain: 'niles', amount: '1'}));
check('no ref/repeat: keys unchanged', JSON.stringify(plain) === JSON.stringify(['$stream', 'network', 'token', 'amount']), plain.join(','));
const withBoth = await ownerKeys(() => client.transferOnLedger({to: OTHER, chain: 'niles', amount: '1', ref: 'inv-1', repeat: true}));
check('ref then repeat, appended last', JSON.stringify(withBoth) === JSON.stringify(['$stream', 'network', 'token', 'amount', 'ref', 'repeat']), withBoth.join(','));
const falseRepeat = await ownerKeys(() => client.transferOnLedger({to: OTHER, chain: 'niles', amount: '1', repeat: false}));
check('repeat:false is not written', !falseRepeat.includes('repeat'));
const l1 = await ownerKeys(() => client.send({chain: 'niles', to: 'TLyqzVGLV1srkB7dToTAEqgDSfPtXRJZYH', amount: '1', settlement: 'l1', ref: 'inv-1'}));
check('L1 send appends ref after to', JSON.stringify(l1) === JSON.stringify(['$stream', 'network', 'token', 'amount', 'to', 'ref']), l1.join(','));

for (const bad of ['', 'r'.repeat(257)]) {
  let code: string | undefined;
  try {
    await client.transferOnLedger({to: OTHER, chain: 'niles', amount: '1', ref: bad});
  } catch (e) {
    code = (e as VarnirError).code;
  }
  check(`ref of length ${bad.length} refused client-side as VALIDATION`, code === 'VALIDATION');
}

if (failed) {
  console.error(`\n${failed} check(s) failed`);
  process.exit(1);
}
