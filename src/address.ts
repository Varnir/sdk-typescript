/**
 * L1 destination validation, run by `send()` before anything is signed or
 * looked up (core-contract.md section 5.2).
 *
 * One rule per address family, chosen by the NETWORK's registry family:
 *  - evm:     `0x` + 40 hex. A mixed-case address must carry a valid EIP-55
 *             checksum; all-lower or all-upper carries none and is accepted.
 *  - tron:    a base58check T-address (21 bytes, version byte 0x41).
 *  - bitcoin: btc-core's `decodeAddress` for the network (bech32/bech32m/
 *             base58check, right HRP or version byte, types we pay).
 * Any other family FAILS CLOSED: there is no rule to check it against, so it is
 * refused (VALIDATION, naming the family) rather than let through unchecked.
 *
 * Bitcoin is NOT reimplemented: it is @varnir/btc-core, the same rules the
 * contracts and gateway use.
 */
import {keccak_256} from '@noble/hashes/sha3';
import {bytesToHex, utf8ToBytes} from '@noble/hashes/utils';
import {base58checkDecode, decodeAddress} from '@varnir/btc-core';
import {tryNetworkFacts} from '@varnir/network-codes';
import {VarnirError} from './errors.js';

function evmOk(address: string): boolean {
  if (!/^0x[0-9a-fA-F]{40}$/.test(address)) return false;
  const body = address.slice(2);
  if (body === body.toLowerCase() || body === body.toUpperCase()) return true;
  const lower = body.toLowerCase();
  const hash = bytesToHex(keccak_256(utf8ToBytes(lower)));
  let expected = '';
  for (let i = 0; i < lower.length; i++) {
    expected += parseInt(hash[i]!, 16) >= 8 ? lower[i]!.toUpperCase() : lower[i];
  }
  return expected === body;
}

function tronOk(address: string): boolean {
  try {
    const payload = base58checkDecode(address);
    return payload.length === 21 && payload[0] === 0x41 && address.length === 34;
  } catch {
    return false;
  }
}

/**
 * The reason `address` is not a valid destination on `network` (any registry
 * code or alias, enabled or not), or null when it is valid. Pure.
 */
export function l1AddressProblem(network: string, address: string): string | null {
  const facts = tryNetworkFacts(network);
  if (!facts) return `unknown network '${network}'`;
  if (typeof address !== 'string' || address.length === 0) return 'the address is empty';
  switch (facts.family) {
    case 'evm':
      if (!/^0x[0-9a-fA-F]{40}$/.test(address)) return `${address} is not an EVM address (0x and 40 hex characters) for ${facts.canonical}`;
      return evmOk(address) ? null : `${address} fails its EIP-55 checksum`;
    case 'tron':
      return tronOk(address) ? null : `${address} is not a valid Tron address (base58check, starts with T) for ${facts.canonical}`;
    case 'bitcoin':
      try {
        decodeAddress(facts.canonical, address);
        return null;
      } catch (error) {
        return `${address} is not a valid Bitcoin address for ${facts.canonical}: ${(error as Error).message}`;
      }
    default:
      return `${facts.canonical} is in the '${facts.family}' address family, which has no destination rules; refusing rather than send unchecked`;
  }
}

/** True when `address` is a valid destination on `network`. */
export function isValidL1Address(network: string, address: string): boolean {
  return l1AddressProblem(network, address) === null;
}

/** Throws `VarnirError('VALIDATION')` naming the problem; returns when valid. */
export function assertValidL1Address(network: string, address: string): void {
  const problem = l1AddressProblem(network, address);
  if (problem) throw new VarnirError('VALIDATION', problem);
}
