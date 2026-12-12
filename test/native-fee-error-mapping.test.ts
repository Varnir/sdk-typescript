/**
 * User pays token gas: Varnir.CryptoTransfer's refusal of a user-pays token withdrawal whose sender cannot hold the
 * network fee in the native coin (and the tenant gateway's 409, which leads with the same code) maps to
 * INSUFFICIENT_NATIVE_FOR_FEE, never to INSUFFICIENT_BALANCE or the generic bucket.
 */
import assert from 'node:assert/strict';
import {classifyRejectionMessage} from '../src/errors';

const ledger = 'INSUFFICIENT_NATIVE_FOR_FEE: Network fee - not enough native coin on niles: this withdrawal sets aside up to 14645000 (smallest units) for the network fee and 4200000 are available. What is not used comes back when it confirms. {"code":"INSUFFICIENT_NATIVE_FOR_FEE","network":"niles","needed":"14645000","available":"4200000","shortBy":"10445000"}';
assert.equal(classifyRejectionMessage(ledger), 'INSUFFICIENT_NATIVE_FOR_FEE');
assert.equal(classifyRejectionMessage(`Runtime Vote Revert: ${ledger}`), 'INSUFFICIENT_NATIVE_FOR_FEE');
assert.notEqual(classifyRejectionMessage('Part-Balance to low : 1 < 2'), 'INSUFFICIENT_NATIVE_FOR_FEE');
console.log('native-fee-error-mapping ok');
