/**
 * Tenant-tagged transfers (the sub-tenancy design §4.5) and the pure functions they need.
 *
 * The shard and fee functions below mirror the `tenant-fee` block every fee-taking contract carries
 * (Varnir.CryptoTransfer's tenantShardIndex, tenantShardFor, tenantShardStreamId, tenantComputeFee,
 * tenantAdjustedBase, tenantMemberHashFor, tenantSigningOf). The ledger recomputes every one of them, so these exist
 * to build the exact transaction it expects and to refuse early with a clear reason. The tenant gateway imports them
 * from here, so the gateway and the SDK cannot drift apart.
 *
 * buildMembershipTransfer is the SDK's own builder for a member's tagged transfer in `membership` signing: the shard
 * goes in `$o.tenant` unsigned, so no tenant-gateway signature is needed. A `live` tenant signs every transfer with its
 * tenant key, which only its gateway holds: that is refused here (TENANT_NEEDS_GATEWAY).
 *
 * Platform-agnostic (no node:crypto): @noble/hashes, as entry-node.ts.
 */
import {sha256} from '@noble/hashes/sha256';
import {bytesToHex, utf8ToBytes} from '@noble/hashes/utils';
import {VarnirError} from './errors.js';
import {contractRef} from './networks.js';

const sha256Hex = (v: string): string => bytesToHex(sha256(utf8ToBytes(v)));
const HEX64 = /^[0-9a-f]{64}$/;
const DIGITS = /^[0-9]{1,40}$/;
const TEN_THOUSAND = BigInt(10000);

/** Which shard a sender uses: the first 8 hex chars of sha256(sender stream id), mod the shard count. Mirrors tenantShardIndex. */
export function shardIndex(senderStreamId: string, shards: number): number {
  if (!Number.isInteger(shards) || shards < 1) throw new Error('shards must be a positive whole number');
  return parseInt(sha256Hex(senderStreamId).slice(0, 8), 16) % shards;
}

/** The id of a tenant's shard stream: sha256(tenantId + "tenant.shard." + index). Mirrors tenantShardStreamId. */
export function shardStreamId(tenantId: string, index: number): string {
  return sha256Hex(tenantId + 'tenant.shard.' + index);
}

/** Reserved (priority) shards start here, past every hashed range (RESERVED_BASE in Varnir.Tenants). */
export const RESERVED_BASE = 256;
/** The most reserved shards a tenant may have (PRIORITY_SHARDS_MAX in Varnir.Tenants). */
export const PRIORITY_SHARDS_MAX = 8;

/**
 * Which shard a sender uses under `feeConfig`: its reserved shard when `feeConfig.priority` names it (a priority
 * sharded account Varnir assigned), otherwise shardIndex. Mirrors tenantShardFor, including the refusal of a malformed map.
 */
export function shardIndexFor(senderStreamId: string, feeConfig: any): number {
  const p = feeConfig?.priority;
  if (p && typeof p === 'object' && Object.keys(p).includes(senderStreamId)) {
    const i = p[senderStreamId];
    if (!Number.isInteger(i) || i < RESERVED_BASE || i >= RESERVED_BASE + PRIORITY_SHARDS_MAX) throw new Error("the tenant's priority shard map is malformed");
    return i;
  }
  return shardIndex(senderStreamId, feeConfig?.shards);
}

/** Every shard index a tenant ever created, hashed then reserved. */
export function allShardIndexes(master: any): number[] {
  const n = Number.isInteger(master?.shardsCreated) && master.shardsCreated > 0 ? master.shardsCreated : 0;
  const r = Number.isInteger(master?.reservedCreated) && master.reservedCreated > 0 ? master.reservedCreated : 0;
  return [...Array.from({length: n}, (_, i) => i), ...Array.from({length: r}, (_, k) => RESERVED_BASE + k)];
}

/** The shard-copy epoch Varnir.Tenants writes and trusts (tenantCopyEpoch in the tenant-fee block); bumped together after a rollback. */
export const COPY_EPOCH = 1;
/** How long before a copy's lease ends a builder goes back to the master read: a prepared transfer lives 10 minutes, plus clock skew. */
export const COPY_LEASE_MARGIN_MS = 15 * 60_000;

/**
 * Whether the master records that EVERY shard holds its current copy of the fee config, so a transfer can leave out
 * `$r.tenant`: a `copySeq`, and `copySynced` listing every shard index. Varnir.Tenants writes both only in the
 * transaction that rewrote every shard's copy (spec 2026-10-23-tenant-shard-fee-config-and-priority §5-§6). Anything
 * less (a tenant created before copies, or a master without the list) keeps the master read.
 */
export function shardsSynced(master: any, now: number = Date.now()): boolean {
  if (!master || !Number.isSafeInteger(master.copySeq) || master.copySeq < 1 || !Array.isArray(master.copySynced)) return false;
  // M1: only copies of the current contract epoch are trusted (the ledger refuses the others).
  if (master.copyEpoch !== COPY_EPOCH) return false;
  // M2: near the lease's end a transfer prepared now could reach the ledger after it, where the copy is refused.
  if (!Number.isSafeInteger(master.copyValidUntil) || master.copyValidUntil <= now + COPY_LEASE_MARGIN_MS) return false;
  const all = allShardIndexes(master);
  return all.length > 0 && all.every((i) => master.copySynced.includes(i));
}

/** The fee for `amount` under `op`: bps of the amount rounded down, plus the flat part. Mirrors tenantComputeFee. */
export function quoteFee(feeConfig: any, op: string, amount: string): string {
  if (!DIGITS.test(amount)) throw new Error('amount must be a whole-number string');
  const rate = feeConfig?.rates?.[op];
  if (!rate) return '0';
  return ((BigInt(amount) * BigInt(rate.bps)) / TEN_THOUSAND + BigInt(rate.flat)).toString();
}

// ---- tenant deposit fee (the tenant deposit-fee decision; the tenant deposit-fee design §3, §4, §7) ----

/** The hard maximum of a deposit fee's percentage part, 3% (DEPOSIT_FEE_BPS_MAX in Varnir.Tenants). */
export const DEPOSIT_FEE_BPS_MAX = 300;
/** Varnir's ceiling on a tenant it has set none for (`depositFeeCeiling` absent on the master): 1%, no asset caps. */
export const DEPOSIT_FEE_CEILING_DEFAULT = {bps: 100, assets: {}};
const ROW_DIGITS = /^[0-9]{1,30}$/;
const HEX_TOKEN = /^(0x)?[0-9A-Fa-f]+$/;
const TENANT_ID = /^[0-9a-f]{64}$/;

/** The key a rule row is looked up under (Varnir.Deposit tdAssetKey): "<network>:<token>", a hex token in lower case, no token "#native". */
function depositFeeKey(assetKey: string): string {
  const i = assetKey.indexOf(':');
  if (i < 0) return assetKey;
  const token = assetKey.slice(i + 1) || '#native';
  return assetKey.slice(0, i) + ':' + (HEX_TOKEN.test(token) ? token.toLowerCase() : token);
}

/** A rule's row for `key` as whole numbers, or null for none or a malformed one (Varnir.Deposit tdRow). */
function depositFeeRow(assets: any, key: string): {min: bigint; activation: bigint} | null {
  const row = assets && typeof assets === 'object' ? assets[key] : undefined;
  if (!row || typeof row !== 'object') return null;
  if (typeof row.min !== 'string' || !ROW_DIGITS.test(row.min) || typeof row.activation !== 'string' || !ROW_DIGITS.test(row.activation)) return null;
  return {min: BigInt(row.min), activation: BigInt(row.activation)};
}

/** The fee on `a` under bps and a row (Varnir.Deposit tdFee). */
function depositFeeOn(bps: number, row: {min: bigint; activation: bigint} | null, a: bigint, first: boolean): bigint {
  if (!row || a <= BigInt(0)) return BigInt(0);
  let fee = (a * BigInt(bps)) / TEN_THOUSAND;
  if (fee < row.min) fee = row.min;
  if (first) fee += row.activation;
  const cap = (a * BigInt(5000)) / TEN_THOUSAND;
  return fee < cap ? fee : cap;
}

const wholeBps = (v: any): boolean => Number.isInteger(v) && v >= 0;
const lower = (a: bigint, b: bigint): bigint => (a < b ? a : b);

/**
 * The tenant deposit fee on one credited amount under one rule (a fee config's `depositFee` or a wallet's
 * `depositFeeRule` snapshot), in the asset's smallest unit. `assetKey` is "<network>:<token>" as the ledger's layer2
 * keys it ("#native" for a native coin); a hex token is looked up in lower case, as the ledger stores and reads rows.
 * `first` is whether the activation is charged. No rule, a bps that is not a whole number >= 0, no row (or a malformed
 * row) for the asset, or a zero amount: "0". Otherwise max(floor(amount x min(bps, 300) / 10000), min) +
 * (first ? activation : 0), never more than half the amount. Mirrors Varnir.Deposit tdFee. For what a deposit to a
 * wallet is actually charged, use depositFeeCharged.
 */
export function quoteDepositFee(rule: any, assetKey: string, amount: string, first: boolean): string {
  if (!DIGITS.test(amount)) throw new Error('amount must be a whole-number string');
  if (!rule || typeof rule !== 'object' || !wholeBps(rule.bps)) return '0';
  return depositFeeOn(Math.min(rule.bps, DEPOSIT_FEE_BPS_MAX), depositFeeRow(rule.assets, depositFeeKey(assetKey)), BigInt(amount), first).toString();
}

/**
 * What the ledger charges on one deposit of `amount` in `assetKey` to a tenant deposit wallet, from the wallet's stream
 * state (its `tenant`, `depositFeeRule` snapshot and `depositFeeActivated`), the tenant's current rule
 * (`feeConfig.depositFee`) and Varnir's ceiling (the master's `depositFeeCeiling`; absent or not an object is the 1%
 * default with no asset caps). Mirrors Varnir.Deposit tdRuleOf, tdAssetKey, tdRow, tdFee and tdTake:
 * - the snapshot counts only on a wallet whose `tenant` is a tenant id equal to the snapshot's `tenantId`, with bps a
 *   whole number 0..300 and `assets` an object; otherwise 0;
 * - the activation is charged only when the snapshot's row for the asset has one and the wallet has no
 *   `depositFeeActivated`;
 * - the fee is the lower of the fee under the snapshot and the fee under the current rule clamped to the ceiling
 *   (bps = min(current, ceiling, 300); min and activation each at most the ceiling row's, 0 with no valid ceiling row);
 *   no current rule, no valid current row, or a bps that is not a whole number >= 0: 0.
 * One case it cannot see: a second deposit to a new wallet in the same ledger transaction pays no activation (pass the
 * wallet with `depositFeeActivated` set for it).
 */
export function depositFeeCharged(walletState: any, current: any, ceiling: any, assetKey: string, amount: string): string {
  if (!DIGITS.test(amount)) throw new Error('amount must be a whole-number string');
  const a = BigInt(amount);
  const w = walletState;
  if (!w || typeof w !== 'object' || typeof w.tenant !== 'string' || !TENANT_ID.test(w.tenant)) return '0';
  const r = w.depositFeeRule;
  if (!r || typeof r !== 'object' || r.tenantId !== w.tenant || !Number.isInteger(r.bps) || r.bps < 0 || r.bps > DEPOSIT_FEE_BPS_MAX) return '0';
  if (!r.assets || typeof r.assets !== 'object' || Array.isArray(r.assets)) return '0';
  const key = depositFeeKey(assetKey);
  const snapRow = depositFeeRow(r.assets, key);
  if (!snapRow || a <= BigInt(0)) return '0';
  const first = snapRow.activation > BigInt(0) && !w.depositFeeActivated;
  const c = ceiling && typeof ceiling === 'object' ? ceiling : DEPOSIT_FEE_CEILING_DEFAULT;
  let curFee = BigInt(0);
  if (current && typeof current === 'object' && wholeBps(current.bps) && wholeBps(c.bps)) {
    const curRow = depositFeeRow(current.assets, key);
    const capRow = depositFeeRow(c.assets, key) ?? {min: BigInt(0), activation: BigInt(0)};
    if (curRow) curFee = depositFeeOn(Math.min(current.bps, c.bps, DEPOSIT_FEE_BPS_MAX), {min: lower(curRow.min, capRow.min), activation: lower(curRow.activation, capRow.activation)}, a, first);
  }
  return lower(depositFeeOn(r.bps, snapRow, a, first), curFee).toString();
}

/**
 * The deposit fee snapshot a tenant deposit wallet carries (`depositFeeRule`, written by Varnir.AssignOwner), read from
 * the wallet's stream state, or null when it has none, it is not for the wallet's tenant (the wallet's `tenant` not a
 * tenant id, or not the rule's `tenantId`: the ledger charges nothing then), or it is malformed: version not a whole
 * number, bps not a whole number from 0 to DEPOSIT_FEE_BPS_MAX, assets not an object, or a row's min or activation not
 * a whole-number string.
 */
export function parseDepositFeeRule(walletState: any): {tenantId: string; version: number; bps: number; assets: Record<string, {min: string; activation: string}>} | null {
  const r = walletState?.depositFeeRule;
  if (!r || typeof r !== 'object' || Array.isArray(r)) return null;
  if (typeof walletState.tenant !== 'string' || !TENANT_ID.test(walletState.tenant) || r.tenantId !== walletState.tenant) return null;
  if (!Number.isSafeInteger(r.version) || r.version < 0) return null;
  if (!Number.isInteger(r.bps) || r.bps < 0 || r.bps > DEPOSIT_FEE_BPS_MAX) return null;
  if (!r.assets || typeof r.assets !== 'object' || Array.isArray(r.assets)) return null;
  const assets: Record<string, {min: string; activation: string}> = {};
  for (const key of Object.keys(r.assets)) {
    const row = r.assets[key];
    if (!row || typeof row !== 'object' || Array.isArray(row)) return null;
    if (typeof row.min !== 'string' || !ROW_DIGITS.test(row.min) || typeof row.activation !== 'string' || !ROW_DIGITS.test(row.activation)) return null;
    assets[key] = {min: row.min, activation: row.activation};
  }
  return {tenantId: r.tenantId, version: r.version, bps: r.bps, assets};
}

/**
 * A parent's rates for `op` adjusted for one partner: bps and flat each scaled by (10000 + adjust) / 10000, rounded
 * down, the factor never below 0 and bps never above 10000. Mirrors tenantAdjustedBase.
 */
export function adjustedBase(rates: any, op: string, adjust: number): {rates: Record<string, {bps: number; flat: string}>} {
  if (!Number.isInteger(adjust) || adjust < -10000 || adjust > 10000) throw new Error("the partner's baseAdjustBps is malformed");
  const rate = rates?.[op];
  if (!rate) return {rates: {}};
  const factor = BigInt(Math.max(0, 10000 + adjust));
  const bps = (BigInt(rate.bps) * factor) / TEN_THOUSAND;
  return {rates: {[op]: {bps: Number(bps > TEN_THOUSAND ? TEN_THOUSAND : bps), flat: ((BigInt(rate.flat) * factor) / TEN_THOUSAND).toString()}}};
}

/**
 * What a sender under a sub-tenant pays for `amount` (spec §4.2): `base` from the parent's current rates adjusted by
 * the sub's terms, `overlay` from the sub's own rates, each rounded down on its own; `fee` is the two together, the
 * most the sender signs. Mirrors the sub-tenant branch of tenantPrepare.
 */
export function quoteSplit(sub: any, parent: any, op: string, amount: string): {base: string; overlay: string; fee: string} {
  const terms = sub?.feeConfig?.terms ?? {};
  const base = quoteFee(adjustedBase(parent?.feeConfig?.rates, op, terms.baseAdjustBps ?? 0), op, amount);
  const overlay = quoteFee(sub?.feeConfig, op, amount);
  return {base, overlay, fee: (BigInt(base) + BigInt(overlay)).toString()};
}

/** How a tenant (or sub-tenant) proves a sender belongs to it: absent is "live", as on the ledger (tenantSigningOf). */
export function signingMode(master: any): 'live' | 'membership' {
  const s = master?.signing;
  if (s === undefined || s === null) return 'live';
  if (typeof s !== 'object' || (s.mode !== 'live' && s.mode !== 'membership')) throw new Error("the tenant's signing mode is malformed");
  return s.mode;
}

/**
 * The membership record's hash `join` writes for `senderId` under `master` (spec §4.5):
 * sha256(tenantId|subId|senderId|"varnir.tenant.member"), where a sub names its parent and itself and a tenant with no
 * parent names itself and "". Mirrors tenantMemberHashFor.
 */
export function tenantMemberHash(master: any, senderId: string): string {
  const sub = typeof master?.parentId === 'string';
  const tenantId = sub ? master.parentId : master?.tenantId;
  const subId = sub ? master.tenantId : '';
  return sha256Hex(tenantId + '|' + subId + '|' + senderId + '|varnir.tenant.member');
}

/**
 * Why `senderState` (the sender's own stream state) holds no usable membership of `master`, or null. The same checks
 * as tenantAssertMember, in its order: the record (its hash), then the tenant's `revokedBefore`. There is no
 * membership lease (the tenancy leave-and-fallback decisions, decision 3; testnet contracts 1.0.168):
 * `join` still writes `tm.expires`, but neither the ledger nor this reads it, so a member stays one until it leaves,
 * its tenancy revokes it, or Varnir stops the tenancy (the ledger's fallback). `_at` is kept for callers' signatures.
 */
export function membershipProblem(master: any, senderId: string, senderState: any, _at?: number): VarnirError | null {
  const tm = senderState?.tm;
  if (!tm || typeof tm !== 'object' || tm.h !== tenantMemberHash(master, senderId)) {
    return new VarnirError('TENANT_NOT_MEMBER', `This identity is not a member of tenant ${master?.tenantId}: join it first (through the tenant's own app or gateway).`);
  }
  const before = Number.isSafeInteger(master?.revokedBefore) ? master.revokedBefore : 0;
  if (!Number.isSafeInteger(tm.issued) || !(tm.issued > before)) {
    return new VarnirError('TENANT_NOT_MEMBER', `This identity's membership of tenant ${master?.tenantId} was revoked: join again.`);
  }
  return null;
}

// ---- tag-free tenancy fees, client side (the tenancy-leave and tag-free-fees design B7,
// review M3/M4/R2 in the backlog) ----

/** The tenancy the sender's own membership record names (`tm.m`, 64 hex), or null: no record, or one without `m`. */
export function membershipTenancyId(senderState: any): string | null {
  const tm = senderState?.tm;
  return tm && typeof tm === 'object' && typeof tm.m === 'string' && HEX64.test(tm.m) ? tm.m : null;
}

/**
 * The tenancy whose shard a send with no caller-named tenancy must name, or null to send as before (untagged). Mirrors
 * Varnir.CryptoTransfer's tenantOfIdentity, the rule the ledger refuses an untagged member send by once tag-free fees
 * are on ("this identity belongs to a tenancy: name its shard"): the record names `tm.m`; `master` is the tenant master
 * at that id; `tm.h` hashes to it; `tm.issued` is after its `revokedBefore`; it is not suspended (`suspended` exactly
 * false); a sub-tenancy's `parent` is a tenant master at its `parentId` that is not suspended; and it signs in
 * `membership` mode. Anything else (no record, no `m`, revoked, stopped, a live or malformed signing mode, no master
 * there) is null: the ledger treats that sender as the hub, so naming a shard would be wrong. `master` and `parent` are
 * the documents read off the ledger (null when absent). Never names a tenancy the sender is not a member of.
 */
export function identityTenancy(senderId: string, senderState: any, master: any, parent?: any): string | null {
  const m = membershipTenancyId(senderState);
  if (m === null) return null;
  const tm = senderState.tm;
  if (!master || master.kind !== 'varnir.tenant' || master.tenantId !== m) return null;
  if (tm.h !== tenantMemberHash(master, senderId)) return null;
  const before = Number.isSafeInteger(master.revokedBefore) ? master.revokedBefore : 0;
  if (!Number.isSafeInteger(tm.issued) || !(tm.issued > before)) return null;
  if (master.suspended !== false) return null;
  if (typeof master.parentId === 'string') {
    if (!parent || parent.kind !== 'varnir.tenant' || parent.tenantId !== master.parentId) return null;
    if (parent.suspended !== false) return null;
  }
  try {
    if (signingMode(master) !== 'membership') return null;
  } catch {
    return null;
  }
  return m;
}

/**
 * The ledger's refusals of a tagged transfer that mean "tag-free fees are not on yet": with the switch
 * (`tenantFeeFromIdentity`) off, a shard named with no tenant id (tenantIdlessShardRefusal), a treasury or co-sign
 * raise, a spending-policy key and a shard that is out of credits refuse a tagged send that the same send untagged
 * would make (Varnir.CryptoTransfer tenantRaisePlanRefusal, the policy block, tenantFloatPlan). A send the client tagged ON ITS OWN (the caller named no tenancy) is sent once
 * more untagged after one of these, so a member keeps sending as before while the switch is off; once it is on, the
 * untagged retry is refused too ("name its shard") and the first refusal is what the caller sees.
 */
export const SWITCH_OFF_TAG_REFUSALS: readonly RegExp[] = [
  /a shard named without a tenant id needs tag-free fees/,
  /a tenant-tagged transfer cannot be held for co-signing yet/,
  /a key with a spending policy cannot send a tenant-tagged transfer/,
  /this tenant is out of credits/,
  // A contract from before tag-free withdrawals (testnet CryptoTransfer 1.0.172) checks the tag shape before it looks at the
  // shard: it refuses a member's withdrawal that names its shard with no tenant id. The same send, plain, is what it did before.
  /the tenant tag must be \{id, version, maxFee\}/,
];

/** Whether a ledger refusal is one of SWITCH_OFF_TAG_REFUSALS. */
export function isSwitchOffTagRefusal(message: string): boolean {
  return SWITCH_OFF_TAG_REFUSALS.some((r) => r.test(message));
}

/**
 * R2: the shard a confirm of a co-sign proposal must name as `$o.tenant`, or null. A proposal raised with tag-free fees
 * on holds its tenancy fee in escrow (`tenantFee`, state "held", Varnir.CryptoTransfer tenantRaiseBook); the confirm
 * pays it to that shard and is refused unless it names it (tenantEscrowPrep).
 */
export function proposalEscrowShard(proposalDoc: any): string | null {
  const e = proposalDoc?.tenantFee;
  return e && typeof e === 'object' && e.state === 'held' && typeof e.shard === 'string' && HEX64.test(e.shard) ? e.shard : null;
}

/**
 * The shape a member's self-tagged transfer is sent in, from buildMembershipTransfer's `tx` (the gateway shape, which
 * always signs the quote as `maxFee`), the fee quoted at build time and the caller's OPTIONAL cap `maxFee` (smallest
 * unit; optional by Adam's decision of 2026-11-30, HIGHLY RECOMMENDED: pass the fee the user was shown). The ledger:
 * no cap, the send processes (refused if the fee is above 3% of the amount, NO_BOUND_MAX_BPS, and refused right after a fee
 * rise until a cap is signed); fee <= cap, it processes; fee > cap, it fails.
 * - A cap: the tagged form, `{id, version, [parentVersion,] maxFee: cap}` with `$r.tenant` while the shard copies are
 *   not all current (M3). A cap below the quote, or not a whole-number string, is refused here (VALIDATION, nothing
 *   signed).
 * - No cap: the tag-free form, `{version, [parentVersion]}` with NO `id` and NO `maxFee`, the shard in `$o.tenant`, no
 *   `$r.tenant` (the ledger prices it from the shard's locked copy and refuses `$r.tenant` on that path) and a sub's
 *   `$r.parent`. With tag-free fees off the ledger refuses a shard named without an id (SWITCH_OFF_TAG_REFUSALS), and
 *   the client sends it untagged, as before.
 * Returns a copy; `tx` is not changed.
 */
export function feeBoundShape(tx: any, quoteFee: string, maxFee: string | undefined): any {
  const out = JSON.parse(JSON.stringify(tx));
  const tag = out.$i.owner.tenant;
  if (maxFee !== undefined) {
    if (!DIGITS.test(maxFee)) throw refuse("maxTenantFee must be a whole-number string in the asset's smallest unit");
    if (BigInt(quoteFee) > BigInt(maxFee)) {
      throw refuse(`This identity's tenancy now charges a fee of ${quoteFee} on this transfer, above the ${maxFee} agreed. Nothing was signed; review the fee and send again.`);
    }
    tag.maxFee = maxFee;
    return out;
  }
  delete tag.id;
  delete tag.maxFee;
  if (out.$r) {
    delete out.$r.tenant;
    if (Object.keys(out.$r).length === 0) delete out.$r;
  }
  return out;
}

/** The tenancy fee a member's send pays, per op, as quoteTenantFee returns it (smallest unit of the asset sent). */
export interface TenantFeeQuote {
  /** The tenancy the sender's own membership record names (`tm.m`). */
  tenantId: string;
  /** The sender's one valid shard of it (shardIndexFor under the master's fee config). */
  shardId: string;
  /** On a ledger transfer (and an invoice payment): `rates.transfer`; for a sub-tenancy, the parent's base plus the sub's overlay. */
  transfer: {fee: string; base?: string; overlay?: string};
  /** On an L1 withdrawal (W2, member-paid): `rates.withdrawal`, the same way. */
  withdrawal: {fee: string; base?: string; overlay?: string};
}

/**
 * The fee `op` carries for `amount` under `master` (and `parent` for a sub-tenancy): quoteSplit for a sub, quoteFee
 * otherwise. Mirrors tenantPrepare's pricing, as buildMembershipTransfer quotes a transfer.
 */
export function quoteMemberFee(master: any, parent: any, op: 'transfer' | 'withdrawal', amount: string): {fee: string; base?: string; overlay?: string} {
  if (typeof master?.parentId === 'string') return quoteSplit(master, parent, op, amount);
  return {fee: quoteFee(master?.feeConfig, op, amount)};
}

export interface MemberWithdrawalInput {
  /** The plain (untagged) withdrawal `$tx` (`$entry` "sign"), as VarnirClient.send builds it; not changed. */
  tx: any;
  /** The sender identity (the member). */
  from: string;
  /** Raw smallest-unit amount, a whole-number string (`$i.owner.amount`). */
  amount: string;
  /** The tenancy the sender's membership record names (`tm.m`). */
  tenantId: string;
  /** That tenancy's master stream state, read off the ledger. */
  master: any;
  /** The parent's master state, when `master` is a sub-tenancy. */
  parent?: any;
  /** The sender's own stream state (its `tm` record). */
  senderState: any;
  /** OPTIONAL, highly recommended: the most tenancy fee the member agreed to (the fee it was shown), smallest unit. */
  maxFee?: string;
}

export interface MemberWithdrawal {
  /** The `$tx` to sign. */
  tx: any;
  shardId: string;
  quote: {fee: string; total: string; base?: string; overlay?: string};
  /** The entry-node label: the tenant family root (the parent's id for a sub-tenancy). */
  entryLabel: string;
}

/**
 * W2 (B6 of the tenancy-leave and tag-free-fees design), the member-paid withdrawal: the plain
 * withdrawal `tx` with the member's shard named UNSIGNED in `$o.tenant` and the fee bound `$i.owner.tenant = {version,
 * [parentVersion,] [maxFee]}`, never an `id` and never `$r.tenant` (Varnir.CryptoTransfer tenantIdentityFeeVote prices it
 * from the shard's locked copy and refuses `$r.tenant`; an id would make it the tenant-paid kind, which needs the tenant
 * key's signature on `$i.tenant`). A sub-tenancy adds `parentVersion` and `$r.parent`. With tag-free fees on, the member
 * pays Varnir's price from its own credits and the tenancy's `rates.withdrawal` fee goes to the shard (held on the
 * presign, settled by `tenantwdsettle`); with them off the ledger refuses a shard named with no id
 * (SWITCH_OFF_TAG_REFUSALS) and the client sends the plain withdrawal. No cap: the ledger refuses a fee above 3% of the
 * amount (NO_BOUND_MAX_BPS). A cap below the fee quoted now, or not a whole-number string: VALIDATION, nothing signed.
 * Refuses like buildMembershipTransfer for a `live` tenancy (TENANT_NEEDS_GATEWAY), a non-member (TENANT_NOT_MEMBER)
 * or an unusable fee config (VALIDATION).
 */
export function buildMemberWithdrawal(input: MemberWithdrawalInput): MemberWithdrawal {
  const {master, parent, tenantId} = input;
  if (!HEX64.test(tenantId)) throw refuse('the tenancy id must be the 64-character hex id of a tenant master');
  if (!DIGITS.test(input.amount) || BigInt(input.amount) < BigInt(1)) throw refuse('amount must be a positive whole-number string');
  if (!master || master.kind !== 'varnir.tenant' || master.tenantId !== tenantId) throw new VarnirError('NOT_FOUND', `${tenantId} is not a tenant stream`);
  const cfg = master.feeConfig;
  if (!cfg || !Number.isInteger(cfg.version) || !Number.isInteger(cfg.shards)) throw refuse('The tenant has no usable fee config.');
  let mode: 'live' | 'membership';
  try {
    mode = signingMode(master);
  } catch (e) {
    throw refuse(e instanceof Error ? e.message : String(e));
  }
  if (mode !== 'membership') {
    throw new VarnirError('TENANT_NEEDS_GATEWAY', 'This tenant signs every operation (signing live): withdraw through the tenant gateway.');
  }
  const isSub = typeof master.parentId === 'string';
  if (isSub && (!parent || parent.kind !== 'varnir.tenant' || parent.tenantId !== master.parentId || !parent.feeConfig || !Number.isInteger(parent.feeConfig.version))) {
    throw new VarnirError('NOT_FOUND', "The sub-tenant's parent master could not be read.");
  }
  const member = membershipProblem(master, input.from, input.senderState);
  if (member) throw member;
  let quote: {fee: string; base?: string; overlay?: string};
  let index: number;
  try {
    quote = quoteMemberFee(master, parent, 'withdrawal', input.amount);
    index = shardIndexFor(input.from, cfg);
  } catch (e) {
    throw refuse(e instanceof Error ? e.message : String(e));
  }
  if (input.maxFee !== undefined) {
    if (!DIGITS.test(input.maxFee)) throw refuse("maxTenantFee must be a whole-number string in the asset's smallest unit");
    if (BigInt(quote.fee) > BigInt(input.maxFee)) {
      throw refuse(`This identity's tenancy now charges a fee of ${quote.fee} on this withdrawal, above the ${input.maxFee} agreed. Nothing was signed; review the fee and send again.`);
    }
  }
  const shardId = shardStreamId(tenantId, index);
  const tx = JSON.parse(JSON.stringify(input.tx));
  tx.$i.owner.tenant = {
    version: cfg.version,
    ...(isSub ? {parentVersion: parent.feeConfig.version} : {}),
    ...(input.maxFee !== undefined ? {maxFee: input.maxFee} : {}),
  };
  tx.$o = {...(tx.$o ?? {}), tenant: {$stream: shardId}};
  if (tx.$r) delete tx.$r.tenant;
  if (isSub) tx.$r = {...(tx.$r ?? {}), parent: master.parentId};
  return {
    tx,
    shardId,
    quote: {...quote, total: (BigInt(input.amount) + BigInt(quote.fee)).toString()},
    entryLabel: isSub ? master.parentId : tenantId,
  };
}

export interface MembershipTransferInput {
  /** Varnir.CryptoTransfer's contract id. */
  cryptoTransferId: string;
  namespace: string;
  /** The sender identity (the member). */
  from: string;
  /** The recipient identity. */
  to: string;
  /** Ledger network code ('TRX-NILE', ...), as `$i.owner.network`. */
  network: string;
  /** L2 partition token key ('#native' or the normalised contract address). */
  token: string;
  /** Raw smallest-unit amount, a whole-number string. */
  amount: string;
  /** The id the tag names: the tenant (or sub-tenant) the sender joined. */
  tenantId: string;
  /** That tenant's master stream state, read off the ledger. */
  master: any;
  /** The parent's master state, when `master` is a sub-tenant (has a `parentId`). */
  parent?: any;
  /** The sender's own stream state (its `tm` record). */
  senderState: any;
  /** `$expire` (ms since epoch), signed with the rest. */
  expire: number;
  /** Clock for the shard-copy and membership checks; default Date.now(). */
  now?: number;
  /** Extra `$i.owner` fields (ref, repeat, toAddress), written after the tag. */
  ownerExtra?: Record<string, unknown>;
  /** Extra `$o.to` fields (`wallet`), written after `$stream`. */
  toExtra?: Record<string, unknown>;
}

export interface MembershipTransfer {
  /** The unsigned `$tx`. */
  tx: any;
  shardId: string;
  /** The fee the tag carries as maxFee (in the transfer's own asset), amount + fee, and the split for a sub-tenant. */
  quote: {fee: string; total: string; base?: string; overlay?: string};
  /** The entry-node label: the tenant family root (the parent's id for a sub-tenant), as the tenant gateway routes. */
  entryLabel: string;
}

const refuse = (message: string) => new VarnirError('VALIDATION', message);

/**
 * The unsigned tagged transfer a member signs in `membership` signing, shaped exactly as the tenant gateway's
 * /v1/prepare builds it (the tenant gateway's src/guard.ts buildTransfer; a test pins the two byte for byte for the plain shape, with no ownerExtra/toExtra, which the gateway never builds): the tag
 * `$i.owner.tenant = {id, version, [parentVersion,] maxFee}` with maxFee the fee quoted now, the sender's shard as an
 * unsigned `$o.tenant`, `$r.tenant` (the master) unless every shard holds a current copy (shardsSynced), and
 * `$r.parent` for a sub-tenant. Throws VarnirError: TENANT_NEEDS_GATEWAY for a `live` tenant, TENANT_NOT_MEMBER when
 * the sender's `tm` record would be refused (no record, another hash, or revoked), VALIDATION for anything else.
 * `tm.expires` is not read: there is no membership lease.
 */
export function buildMembershipTransfer(input: MembershipTransferInput): MembershipTransfer {
  const now = input.now ?? Date.now();
  const {master, parent, tenantId} = input;
  if (!HEX64.test(tenantId)) throw refuse('tenant.id must be the 64-character hex id of a tenant master');
  if (!HEX64.test(input.from) || !HEX64.test(input.to)) throw refuse('from and to must be 64-character hex identity ids');
  if (!DIGITS.test(input.amount) || BigInt(input.amount) < BigInt(1)) throw refuse('amount must be a positive whole-number string');
  if (!master || master.kind !== 'varnir.tenant' || master.tenantId !== tenantId) throw new VarnirError('NOT_FOUND', `${tenantId} is not a tenant stream`);
  if (master.suspended) throw new VarnirError('CONTRACT_REJECTED', 'This tenant is suspended: its tagged transfers are refused.');
  const cfg = master.feeConfig;
  if (!cfg || !Number.isInteger(cfg.version) || !Number.isInteger(cfg.shards)) throw refuse('The tenant has no usable fee config.');
  let mode: 'live' | 'membership';
  try {
    mode = signingMode(master);
  } catch (e) {
    throw refuse(e instanceof Error ? e.message : String(e));
  }
  if (mode !== 'membership') {
    throw new VarnirError('TENANT_NEEDS_GATEWAY', 'This tenant signs every transfer (signing live): its tenant key must sign the shard, so send through the tenant gateway (/v1/prepare and /v1/submit).');
  }

  const isSub = typeof master.parentId === 'string';
  if (master.parentId !== undefined && master.parentId !== null && !isSub) throw refuse("the tenant's parentId is malformed");
  if (isSub) {
    if (!parent || parent.kind !== 'varnir.tenant' || parent.tenantId !== master.parentId || !parent.feeConfig) throw new VarnirError('NOT_FOUND', "The sub-tenant's parent master could not be read.");
    if (parent.parentId !== undefined && parent.parentId !== null) throw refuse("A sub-tenant's parent cannot itself be a sub-tenant.");
    if (parent.suspended !== false) throw new VarnirError('CONTRACT_REJECTED', "This sub-tenant's parent is suspended: its tagged transfers are refused.");
    if (!Number.isInteger(parent.feeConfig.version)) throw refuse("The parent has no usable fee config.");
  }

  const member = membershipProblem(master, input.from, input.senderState);
  if (member) throw member;

  let split: {base: string; overlay: string; fee: string} | null;
  let fee: string;
  let index: number;
  try {
    split = isSub ? quoteSplit(master, parent, 'transfer', input.amount) : null;
    fee = split ? split.fee : quoteFee(cfg, 'transfer', input.amount);
    index = shardIndexFor(input.from, cfg);
  } catch (e) {
    throw refuse(e instanceof Error ? e.message : String(e));
  }
  const shardId = shardStreamId(tenantId, index);
  const tag = isSub ? {id: tenantId, version: cfg.version, parentVersion: parent.feeConfig.version, maxFee: fee} : {id: tenantId, version: cfg.version, maxFee: fee};
  // Built in the gateway's key order (guard.ts buildTransfer), including where `$r` lands when it is dropped and
  // re-added for a synced sub-tenant (after `$expire`), so the JSON the sender signs is the same bytes.
  const tx: any = {
    $contract: contractRef(input.cryptoTransferId),
    $namespace: input.namespace,
    $entry: 'transfer',
    $i: {owner: {$stream: input.from, network: input.network, token: input.token, amount: input.amount, tenant: tag, ...(input.ownerExtra ?? {})}},
    $o: {to: {$stream: input.to, ...(input.toExtra ?? {})}, tenant: {$stream: shardId}},
    $r: {tenant: tenantId},
    $expire: input.expire,
  };
  if (shardsSynced(master, now)) delete tx.$r;
  if (isSub) tx.$r = {...(tx.$r ?? {}), parent: master.parentId};
  const total = (BigInt(input.amount) + BigInt(fee)).toString();
  return {
    tx,
    shardId,
    quote: split ? {fee, total, base: split.base, overlay: split.overlay} : {fee, total},
    entryLabel: isSub ? master.parentId : tenantId,
  };
}
