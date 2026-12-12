/**
 * Address poisoning: is a destination a LOOKALIKE of one the user already pays? (the address-poisoning design)
 *
 * An attacker sends dust from an address that shares the first and last few characters with one the victim uses, hoping
 * the victim later copies the lookalike out of their history. This pure function is the one rule every client uses
 * (wallet, phone, extension, agent connector, SDK), so they all agree.
 *
 * TRUSTED means addresses the user has PAID or SAVED (contacts), plus their own wallets. NEVER pass addresses that have
 * only sent TO the user: that is exactly where the attacker's dust address lives, and an exact match against it would
 * switch the warning off for the address the user is about to pay. Inbound-only senders are the thing being checked
 * (the candidate), never part of the list it is checked against.
 *
 * A null result means "no lookalike" ONLY if the address parsed. An unparseable candidate also gives null, so callers
 * must first validate the exact string they will send (chain-client's l1AddressProblem) and pass that same string here.
 * Cleaning it differently (lower-casing a bech32, stripping an `ethereum:` / `bitcoin:` prefix, removing zero-width
 * characters) would silently switch this check off.
 *
 * What counts as "the same characters":
 *  - The part every address of a kind shares is NOT counted: `0x` on EVM, the leading `T` on Tron, the human-readable
 *    part, separator and witness-version letter on bech32 (`tb1q`, `bc1p`), the version character on legacy Bitcoin.
 *  - EVM and bech32 ignore case (the case is only a checksum). Tron and legacy Bitcoin base58 ARE case-sensitive, so two
 *    of their addresses are the same only if every character matches exactly; but for finding a LOOKALIKE the leading
 *    and trailing characters are compared ignoring case, because c/C, k/K, p/P, s/S, u/U, v/V, w/W, x/X, z/Z look alike
 *    to a person and an attacker grinds the cheaper case-folded match (about 40 times cheaper than an exact one).
 *  - Addresses of different kinds never match each other, and an address equal to a trusted one is not a lookalike.
 *  - Differing only in one or two characters at an end (a typo) is not caught: an attacker cannot grind that, and the
 *    checksums refuse such typos on Tron and Bitcoin.
 *
 * STRONG: the first 3 and last 4 characters match. Chance of an accidental match between two unrelated hex addresses is
 * about 1 in 268 million (16^7), and attackers grind about this many. WEAK: the first 2 and last 2 (about 1 in 65,000
 * per pair), or 6 or more at ONE end alone (wallets and explorers often show just the start or just the end; about 1 in
 * 16 million per pair): a banner, not a stop. All are constants here and in the plan; change them together.
 *
 * Shared test vectors: test/lookalike-vectors.json (the SDK ports copy them).
 */
import {tryNetworkFacts} from '@varnir/network-codes';

export const LOOKALIKE_STRONG = {start: 3, end: 4} as const;
export const LOOKALIKE_WEAK = {start: 2, end: 2} as const;
/** Matching characters at one end alone that make a weak lookalike. */
export const LOOKALIKE_ONE_END = 6;

export type LookalikeLevel = 'strong' | 'weak';

export interface Lookalike {
  /** The trusted address (as given) the candidate resembles. */
  of: string;
  level: LookalikeLevel;
  /** How many leading and trailing characters (of the comparable part) match. */
  start: number;
  end: number;
}

const BASE58 = '[1-9A-HJ-NP-Za-km-z]';

/**
 * The part of an address that is compared, normalised, tagged with its kind so different kinds never meet. Null for
 * anything that is not an address of a kind we compare (an unknown network, a malformed or empty string).
 */
export function comparablePart(network: string, address: string): {kind: string; part: string; full: string} | null {
  const facts = tryNetworkFacts(network);
  if (!facts || typeof address !== 'string') return null;
  const a = address.trim();
  switch (facts.family) {
    case 'evm':
      return /^0x[0-9a-fA-F]{40}$/.test(a) ? {kind: 'evm', part: a.slice(2).toLowerCase(), full: a.toLowerCase()} : null;
    case 'tron':
      return new RegExp(`^T${BASE58}{33}$`).test(a) ? {kind: 'tron', part: a.slice(1), full: a} : null;
    case 'bitcoin': {
      // bech32 / bech32m: one case only; drop `hrp` + `1` + the witness-version letter (q = v0, p = taproot).
      if (/^(?:bc|tb|bcrt)1[a-z0-9]{10,}$/i.test(a) && (a === a.toLowerCase() || a === a.toUpperCase())) {
        const lower = a.toLowerCase();
        const hrp = lower.startsWith('bcrt') ? 4 : 2;
        return {kind: 'bech32', part: lower.slice(hrp + 2), full: lower};
      }
      // Legacy base58 (1…, 3…, m…, n…, 2…): drop the version character; case matters.
      return new RegExp(`^[123mn]${BASE58}{25,34}$`).test(a) ? {kind: 'base58', part: a.slice(1), full: a} : null;
    }
    default:
      return null;
  }
}

function sharedPrefix(a: string, b: string): number {
  const max = Math.min(a.length, b.length);
  let i = 0;
  while (i < max && a[i] === b[i]) i++;
  return i;
}

function sharedSuffix(a: string, b: string, limit: number): number {
  const max = Math.min(a.length, b.length, limit);
  let i = 0;
  while (i < max && a[a.length - 1 - i] === b[b.length - 1 - i]) i++;
  return i;
}

/** True when both are the same address on this network (case rules above). */
export function sameL1Address(network: string, a: string, b: string): boolean {
  const x = comparablePart(network, a);
  const y = comparablePart(network, b);
  return !!x && !!y && x.kind === y.kind && x.full === y.full;
}

/**
 * The trusted address `candidate` most resembles, or null. `trusted` is every address for THIS network the user has
 * PAID or SAVED (never inbound-only senders: see the header). A candidate equal to a trusted address is known, not a
 * lookalike.
 */
export function findLookalike(network: string, candidate: string, trusted: readonly string[]): Lookalike | null {
  const c = comparablePart(network, candidate);
  if (!c || !Array.isArray(trusted)) return null;
  // Base58 kinds are matched ignoring case at the ends (see the header); equality below stays exact.
  const folded = c.kind === 'tron' || c.kind === 'base58';
  const cmp = (part: string) => (folded ? part.toLowerCase() : part);
  const cPart = cmp(c.part);
  let best: Lookalike | null = null;
  let bestScore = -1;
  for (const k of trusted) {
    const p = comparablePart(network, k);
    if (!p || p.kind !== c.kind) continue;
    // The very same address (the full normalised string, not just the compared part) is known, not a lookalike.
    if (p.full === c.full) return null;
    const pPart = cmp(p.part);
    // Same compared part but a different prefix (bc1q vs bc1p, 1 vs 3) or only a different case on a base58 kind: not the
    // same address, and as close as it gets.
    if (pPart === cPart) {
      const score = 2000 + cPart.length;
      if (score > bestScore) {
        bestScore = score;
        best = {of: k, level: 'strong', start: cPart.length, end: 0};
      }
      continue;
    }
    const start = sharedPrefix(cPart, pPart);
    // Suffix is counted only up to what the prefix has not already covered, so a near-identical short string is not double counted.
    const end = sharedSuffix(cPart, pPart, Math.min(cPart.length, pPart.length) - start);
    const level: LookalikeLevel | null =
      start >= LOOKALIKE_STRONG.start && end >= LOOKALIKE_STRONG.end
        ? 'strong'
        : (start >= LOOKALIKE_WEAK.start && end >= LOOKALIKE_WEAK.end) || start >= LOOKALIKE_ONE_END || end >= LOOKALIKE_ONE_END
          ? 'weak'
          : null;
    if (!level) continue;
    const score = (level === 'strong' ? 1000 : 0) + start + end;
    if (score > bestScore) {
      bestScore = score;
      best = {of: k, level, start, end};
    }
  }
  return best;
}
