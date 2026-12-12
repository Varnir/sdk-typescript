/**
 * The tenancy side of paying a ledger invoice (Varnir.CryptoTransfer `payinvoice`, ledgerInvoiceFeeContext;
 * the Varnir.Invoices contract reference): which invoices name a shard, which shard is the creator's, and whether the tenancy can
 * price the payment now. Pure apart from the `readStream` callback, which the caller backs with agreed ledger node reads.
 *
 * A copy of the minigate's hold-invoice.ts invoiceTenancyOf / invoiceCreatorShard / invoiceUnpriceable (minigate
 * names the same shard when it releases a held payment, and cannot import this ESM package, as with entry-node.ts):
 * the same rules, built on this package's shardIndexFor / shardStreamId / COPY_EPOCH. Change both together; the shared
 * vectors pay-invoice-tenancy.json pin this copy.
 */
import {COPY_EPOCH, shardIndexFor, shardStreamId} from './tenant-tag.js';

const HEX64 = /^[0-9a-f]{64}$/;

/**
 * Whether `inv` is a tenancy invoice that must name `$o.invoiceTenant` (ledgerInvoiceFeeContext): 'hub' (tenantId
 * null: must NOT be named), 'malformed' (not checked: paid fee-free, named or not; left unnamed) or 'tenancy' (must be
 * the creator's shard).
 */
export function invoiceTenancyOf(inv: any): 'hub' | 'malformed' | 'tenancy' {
  if (inv.tenantId === null) return 'hub';
  const f = inv.fees;
  if (typeof inv.tenantId !== 'string' || !HEX64.test(inv.tenantId) || !f || typeof f !== 'object' || !f.service || typeof f.service !== 'object') {
    return 'malformed';
  }
  return 'tenancy';
}

/** The fee config a shard's copy carries for `tenantId` (usable or not, as ledgerInvoiceIsCreatorShard reads it), or null. */
function copyFeeConfig(st: any, tenantId: string): any {
  const fc = st && st.copy && typeof st.copy === 'object' && st.copy.tenantId === tenantId ? st.copy.feeConfig : null;
  return fc && typeof fc === 'object' ? fc : null;
}

function isShardOf(st: any, tenantId: string, index: number): boolean {
  return !!st && st.kind === 'varnir.tenant.shard' && st.tenantId === tenantId && st.index === index;
}

/** From shard `index`, follows the shards' own copies until one places the creator on itself. */
async function followCopies(tenantId: string, creator: string, index: number, readStream: (id: string) => Promise<any>): Promise<{id: string; state: any}> {
  const tried: number[] = [];
  for (;;) {
    tried.push(index);
    const id = shardStreamId(tenantId, index);
    const st = await readStream(id);
    if (!isShardOf(st, tenantId, index)) throw new Error('the creator shard is not a shard of the tenancy');
    const fc = copyFeeConfig(st, tenantId);
    if (!fc) return {id, state: st};
    let next: number;
    try {
      next = shardIndexFor(creator, fc);
    } catch {
      // The copy cannot place anyone: the contract reads it as malformed and pays fee-free from any shard of the tenancy.
      return {id, state: st};
    }
    if (next === index) return {id, state: st};
    if (tried.includes(next) || tried.length >= 3) throw new Error("the tenancy's shard copies disagree on the creator's shard");
    index = next;
  }
}

/**
 * The creator's shard of the invoice's tenancy, as the contract proves it: the shard whose own copy's fee config places
 * the creator on it. Starts from the master's fee config, then follows the shard's copy (during a reshard the copy may
 * still place the creator elsewhere). The contract never reads the master, so when the master cannot be read, cannot
 * place the creator, or points at a shard the node does not have yet, it starts again from shard 0's copy (shard 0
 * exists for every tenancy with a shard count). A shard without a fee config copy is named as the master places it:
 * the contract then refuses the payment until the shard syncs (invoiceUnpriceable says so first).
 */
export async function invoiceCreatorShard(tenantId: string, creator: string, readStream: (id: string) => Promise<any>): Promise<{id: string; state: any}> {
  let first: unknown;
  try {
    const master = await readStream(tenantId);
    if (!master || master.kind !== 'varnir.tenant' || master.tenantId !== tenantId) throw new Error('not the tenant master');
    return await followCopies(tenantId, creator, shardIndexFor(creator, master.feeConfig), readStream);
  } catch (e) {
    first = e;
  }
  let start: number;
  try {
    const s0 = await readStream(shardStreamId(tenantId, 0));
    const fc = isShardOf(s0, tenantId, 0) ? copyFeeConfig(s0, tenantId) : null;
    if (!fc) throw first;
    start = shardIndexFor(creator, fc);
  } catch {
    throw first instanceof Error ? first : new Error(String(first));
  }
  return followCopies(tenantId, creator, start, readStream);
}

/**
 * Why the contract would refuse a payment of an open invoice priced from shard state `st` as "retry later", or null.
 * Mirrors ledgerInvoiceFeeContext: the copy must be usable (tenantCopyAsMaster: epoch, validUntil, shape), and unless
 * the tenancy is off (suspended, a sub-tenant) the copy needs an invoice.service credit price of 1 to 1,000,000. A
 * creator who left the tenancy is paid fee-free whatever the price says; that is not read here, so such a payment is
 * still refused while the tenancy has no price.
 */
export function invoiceUnpriceable(st: any, tenantId: string, nowMs: number): string | null {
  const copy = st && st.copy;
  if (!copy || typeof copy !== 'object') return 'the shard holds no fee config copy yet';
  if (copy.epoch !== COPY_EPOCH) return "the shard's fee config copy is from another contract epoch";
  if (!Number.isSafeInteger(copy.validUntil) || !(nowMs <= copy.validUntil)) return "the shard's fee config copy has lapsed";
  const fc = copy.feeConfig;
  if (copy.tenantId !== tenantId || !Number.isSafeInteger(copy.seq) || !fc || typeof fc !== 'object' || !Number.isInteger(fc.version)) {
    return "the shard's fee config copy is malformed";
  }
  if (copy.suspended !== false || typeof copy.parentId === 'string') return null;
  const prices = copy.creditPrices && typeof copy.creditPrices === 'object' ? copy.creditPrices : {};
  const cp = prices['invoice.service'];
  if (!Number.isInteger(cp) || cp < 1 || cp > 1000000) return 'the tenancy has no invoice.service credit price';
  return null;
}
