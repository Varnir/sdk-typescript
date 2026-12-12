/**
 * Approved exchange orders (treasury trading design,
 * the treasury trading design, sections 5
 * and 5.14): what the client reads off the ledger for them. Pure functions,
 * so they are testable without a network and portable as written.
 *
 * An order that needs a second key's approval is raised with
 * Varnir.Swap `proposeOrder`, approved with `approveOrder` (which moves the
 * order's whole give out of the balance into `orderHold[orderHash]` on the
 * identity's own stream), and then settles from that hold.
 */

/** The order a proposal carries: the same signed shape `createOrder` makes. */
export interface ProposedOrder {
  maker: string;
  give: {network: string; token: string; amount: string};
  want: {network: string; token: string; amount: string};
  expire: number;
  salt: string;
  domain?: {namespace: string; contract: string};
}

/** An order proposal, read off its own `swap.order-proposal` stream - the authority on its terms. */
export interface OrderProposal {
  /** The proposal's stream id - what `approveOrder` and `voidOrderProposal` take. */
  id: string;
  /** The identity the order is for. */
  identity: string;
  order: ProposedOrder;
  /** The order signature, by the proposing key. */
  sig: string;
  orderHash: string;
  /** The hash of the key that raised it. The approver must be a different key. */
  proposedBy: string | null;
  /** When it was raised (the ledger's consensus time), as stored. */
  at: string | null;
  /**
   * When it stops being approvable, as an absolute ISO instant. Approval is
   * also refused once the order itself has expired: see `isExpired`.
   */
  expiresAt: string | null;
  /**
   * Whether it can no longer be approved: past `expiresAt` (a missing one
   * reads as expired, as Varnir.Swap reads it) or past `order.expire`.
   */
  isExpired: boolean;
  /** The approving transaction's umid, else null. */
  approved: string | null;
  approvedAt: string | null;
  /** The hash of the key that approved it, else null. */
  approvedBy: string | null;
  /** The voiding transaction's umid, else null. */
  voided: string | null;
  voidedAt: string | null;
  voidedBy: string | null;
}

/** An order proposal waiting for an approving key, as summarised on the identity's own stream. */
export interface PendingOrderApproval {
  /** The proposal's stream id. */
  id: string;
  orderHash: string;
  give: {network: string; token: string; amount: string};
  want: {network: string; token: string; amount: string};
  /** The order's own expiry, ms since epoch. */
  expire: number | null;
  proposedBy: string | null;
  at: string | null;
  expiresAt: string | null;
  isExpired: boolean;
}

const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);

/** Fail-closed, as the contract reads it: a missing or unreadable instant is already past. */
export function isInstantPast(at: string | null | undefined, now: number): boolean {
  if (!at) return true;
  const ms = new Date(at).getTime();
  return Number.isNaN(ms) || now >= ms;
}

/** An order proposal from its stream document, or null when the document is not one (`kind: "swap-order"`). */
export function orderProposalFromDoc(
  id: string,
  raw: Record<string, unknown> | null,
  now: number = Date.now(),
): OrderProposal | null {
  const doc = raw as Record<string, any> | null;
  if (!doc || doc.kind !== 'swap-order' || !doc.order || typeof doc.order !== 'object') return null;
  const expiresAt = str(doc.expiresAt);
  const order = doc.order as ProposedOrder;
  return {
    id,
    identity: str(doc.identity) ?? '',
    order,
    sig: str(doc.sig) ?? '',
    orderHash: str(doc.orderHash) ?? '',
    proposedBy: str(doc.proposedBy),
    at: str(doc.at),
    expiresAt,
    isExpired: isInstantPast(expiresAt, now) || !(Number(order.expire) > now),
    approved: str(doc.approved),
    approvedAt: str(doc.approvedAt),
    approvedBy: str(doc.approvedBy),
    voided: str(doc.voided),
    voidedAt: str(doc.voidedAt),
    voidedBy: str(doc.voidedBy),
  };
}

/**
 * Whether an order giving `give` needs a second key's approval before it can
 * trade - Varnir.Swap's rule (spec 5.9), as far as the client can judge it
 * from the identity's state and the signing key:
 *  - a treasury identity (`hasTreasury`) and a non-owner key (stake below
 *    100), with the WHOLE give over `requiresTreasury` (a string, or keyed
 *    `<network>.<token>`; "-1" never, "0" or missing always); or
 *  - the key's own `coSignOver`, per asset first and then the top-level
 *    value, armed at 0 and above, exceeded by the give.
 * The contract stays the authority; this decides whether to propose.
 */
export function orderNeedsApproval(
  state: {hasTreasury?: unknown; requiresTreasury?: unknown} | null | undefined,
  key: {stake: number; policy?: {coSignOver?: string; rules?: Record<string, {coSignOver?: string}>} | null},
  give: {network: string; token: string; amount: string},
): boolean {
  const amount = BigInt(give.amount);
  if (state?.hasTreasury && key.stake < 100) {
    const req = state.requiresTreasury;
    const min =
      typeof req === 'string' ? req : (req as Record<string, string> | undefined)?.[`${give.network}.${give.token}`] ?? '0';
    if (min !== '-1') {
      let threshold: bigint | null;
      try {
        threshold = BigInt(min);
      } catch {
        threshold = null;
      }
      if (threshold === null || threshold === BigInt(0) || threshold < amount) return true;
    }
  }
  const policy = key.policy;
  if (policy) {
    let rule: {coSignOver?: string} | null = null;
    for (const ruleKey of Object.keys(policy.rules ?? {})) {
      const sep = ruleKey.indexOf(':');
      if (
        ruleKey.slice(0, sep).toLowerCase() === give.network.toLowerCase() &&
        ruleKey.slice(sep + 1).toLowerCase() === give.token.toLowerCase()
      ) {
        rule = policy.rules![ruleKey]!;
        break;
      }
    }
    const coSignOver = rule && rule.coSignOver !== undefined && rule.coSignOver !== null ? rule.coSignOver : policy.coSignOver;
    if (coSignOver !== undefined && coSignOver !== null) {
      try {
        const threshold = BigInt(coSignOver);
        if (threshold >= BigInt(0) && amount > threshold) return true;
      } catch {
        // An unreadable threshold is the contract's to judge.
      }
    }
  }
  return false;
}

/**
 * What an identity's approved orders hold, per partition key
 * (`<network>:<token>`), raw units. Empty for a recovered identity
 * (`recoveredTo` set): recovery copies its state, holds included, to the new
 * identity, which is where they count.
 */
export function heldByPartition(
  state: {recoveredTo?: unknown; orderHold?: Record<string, {network?: unknown; token?: unknown; amount?: unknown}>} | null | undefined,
): Map<string, bigint> {
  const held = new Map<string, bigint>();
  if (!state || (typeof state.recoveredTo === 'string' && state.recoveredTo)) return held;
  for (const hold of Object.values(state.orderHold ?? {})) {
    if (!hold || typeof hold.network !== 'string') continue;
    const token = typeof hold.token === 'string' && hold.token ? hold.token : '#native';
    let amount: bigint;
    try {
      amount = BigInt(String(hold.amount));
    } catch {
      continue;
    }
    const key = `${hold.network}:${token}`;
    held.set(key, (held.get(key) ?? BigInt(0)) + amount);
  }
  return held;
}

/** The order hashes an identity holds funds for - its approved orders, which `reserved` must not count again. */
export function heldOrderHashes(state: {orderHold?: Record<string, unknown>} | null | undefined): Set<string> {
  return new Set(Object.keys(state?.orderHold ?? {}));
}
