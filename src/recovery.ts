/**
 * Social recovery with guardian identities (Varnir.Recovery, scheme `identity-v1`): the transaction inputs, the signed
 * guardian statements, the effective-config rule and the plain reasons for the contract's refusals.
 *
 * Plan: the recovery guardian-keys design (section 8, stage 3). Contract, the source of truth for every
 * entry, field and refusal: Varnir.Recovery. Every input built here is byte-identical to
 * what Varnir's live testnet recovery drill sends; a monorepo-only test compares them and
 * another runs them through the contract in both trees.
 *
 * Pure: no network, no signing. `VarnirClient` (varnir-client.ts) signs and sends what these build.
 */
import {sha256} from '@noble/hashes/sha256';
import {bytesToHex, utf8ToBytes} from '@noble/hashes/utils';

/** The only configuration scheme the contract accepts: guardians are Varnir identity ids. */
export const RECOVERY_SCHEME = 'identity-v1';

/** Domain tags of the signed statements, as the contract's DOMAIN_* constants: one entry's statement never reads as another's. */
export const RECOVERY_DOMAINS = {
  approve: 'varnir.recovery.approve.v1',
  withdraw: 'varnir.recovery.withdraw.v1',
  acknowledge: 'varnir.recovery.acknowledge.v1',
  bond: 'varnir.recovery.bond.v1',
} as const;

/** H2: at least 3 guardians, at most 10, threshold from 2 to the guardian count minus 1. */
export const RECOVERY_MIN_GUARDIANS = 3;
export const RECOVERY_MAX_GUARDIANS = 10;
export const RECOVERY_MIN_THRESHOLD = 2;
/** A signed approve or withdraw statement's `expiresAt` must be at most this far ahead of the ledger's clock. */
export const RECOVERY_STATEMENT_WINDOW_MS = 60 * 60 * 1000;
/** What this client signs: 50 minutes, comfortably inside the window so node clock skew does not refuse it. */
export const RECOVERY_STATEMENT_TTL_MS = 50 * 60 * 1000;
/** A bond hold lasts this long; `start` must take it before then. */
export const RECOVERY_BOND_HOLD_MS = 60 * 60 * 1000;
/** From the threshold being met to `finalAt`: the owner's window to cancel. */
export const RECOVERY_WAIT_MS = 48 * 60 * 60 * 1000;
/** On a completed recovery this share of the bond is added to the recovered account; the rest is burnt. */
export const RECOVERY_BOND_REFUND_PERCENT = 90;
/** The bounds the contract puts on the bond amount (credits; 1 credit = US$0.01). The amount in force is contract data. */
export const RECOVERY_BOND_MIN_CREDITS = 10_000;
export const RECOVERY_BOND_MAX_CREDITS = 100_000;

const ID_PATTERN = /^[0-9a-f]{64}$/;
const hex = (s: string) => bytesToHex(sha256(utf8ToBytes(s)));
const iso = (ms: number) => new Date(ms).toISOString();

/** sha256 hex of a UTF-8 string, as the contract's `this.sha256`. */
export function recoverySha256(s: string): string {
  return hex(s);
}

/** What a guardian signs for the carried keys: sha256 of the JSON of the list, sorted. */
export function recoveryCarryKeysHash(carryKeys: readonly string[]): string {
  return hex(JSON.stringify(carryKeys.slice().sort()));
}

function requireId(value: unknown, what: string): string {
  if (typeof value !== 'string' || !ID_PATTERN.test(value)) throw new Error(`${what} must be a Varnir identity or stream id (64 lower-case hex).`);
  return value;
}

/**
 * The guardian set the contract accepts, checked before anything is signed: an array of 3 to 10 distinct identity ids,
 * none the owner's own, and a whole-number threshold from 2 to the count minus 1. Any other field (an email above all)
 * is refused: a recovery setup is public on the ledger and permanent. The contract checks all of this again and also
 * that each guardian is an existing, eligible identity.
 */
function guardianSet(method: string, owner: string, options: {guardians: readonly string[]; threshold: number}): {guardians: string[]; threshold: number} {
  const extra = Object.keys(options ?? {}).filter((k) => k !== 'guardians' && k !== 'threshold');
  if (extra.length > 0) {
    throw new Error(`${method} refuses ${extra.join(', ')}: a recovery setup is public on the ledger, so it carries only guardian identity ids and a threshold.`);
  }
  const {guardians, threshold} = options;
  if (!Array.isArray(guardians) || guardians.length < RECOVERY_MIN_GUARDIANS || guardians.length > RECOVERY_MAX_GUARDIANS) {
    throw new Error(`${method} needs ${RECOVERY_MIN_GUARDIANS} to ${RECOVERY_MAX_GUARDIANS} guardians.`);
  }
  guardians.forEach((g, i) => {
    requireId(g, `${method}: each guardian`);
    if (guardians.indexOf(g) !== i) throw new Error(`${method}: guardian ${g} is listed twice.`);
    if (g === owner) throw new Error(`${method}: an identity cannot be its own guardian.`);
  });
  if (!Number.isInteger(threshold) || threshold < RECOVERY_MIN_THRESHOLD || threshold > guardians.length - 1) {
    throw new Error(`${method}: the threshold must be a whole number from ${RECOVERY_MIN_THRESHOLD} to ${guardians.length - 1} (the guardian count minus 1).`);
  }
  return {guardians: guardians.slice(), threshold};
}

/** The payer and the identity being recovered: both identity ids, and never the same one (the contract refuses it too). */
function requirePayerAndTarget(method: string, payer: string, target: string): void {
  requireId(target, `${method}: the identity being recovered`);
  requireId(payer, `${method}: the payer`);
  if (payer === target) throw new Error(`${method}: the payer must be a different identity from the one being recovered.`);
}

// ── inputs, one per entry: `i` is $i, `o` is $o ────────────────────────────

/** `setup`, signed by the owner's single stake-100 key. */
export function recoverySetupInput(owner: string, options: {guardians: readonly string[]; threshold: number}) {
  const {guardians, threshold} = guardianSet('setupRecovery', owner, options);
  return {owner: {$stream: owner, scheme: RECOVERY_SCHEME, guardians, threshold}};
}

/** `update`, signed by the owner: a new guardian set (applied after 48 hours), or `{revert: true}` to drop a staged one. */
export function recoveryUpdateInput(owner: string, options: {guardians: readonly string[]; threshold: number} | {revert: true}) {
  if (options && 'revert' in options) {
    if (options.revert !== true || Object.keys(options).length !== 1) throw new Error('updateRecovery: a revert carries only {revert: true}.');
    return {owner: {$stream: owner, revert: true as const}};
  }
  const {guardians, threshold} = guardianSet('updateRecovery', owner, options);
  return {owner: {$stream: owner, scheme: RECOVERY_SCHEME, guardians, threshold}};
}

/** `disable`, signed by the owner: turns recovery off after 48 hours. */
export function recoveryDisableInput(owner: string) {
  return {owner: {$stream: owner}};
}

/** `acknowledge`, signed by the guardian: bound to the owner's config version and the umid of the setup or update that made it. */
export function recoveryAcknowledgeInput(guardian: string, owner: string, configVersion: number, setupUmid: string) {
  return {
    i: {guardian: {$stream: guardian, domain: RECOVERY_DOMAINS.acknowledge, owner, configVersion, setupUmid}},
    o: {owner: {$stream: owner}},
  };
}

/**
 * `bond`, signed by the payer: holds `credits` (the bond in force) for a recovery of `target` by the key whose public
 * key is `newPublicKey` (on-wire form; the hold is bound to its sha256). `notAfter` is 55 minutes from `now`, inside
 * the contract's 1-hour limit.
 */
export function recoveryBondInput(payer: string, newPublicKey: string, target: string, credits: number, now: number) {
  requirePayerAndTarget('bondRecovery', payer, target);
  if (!Number.isInteger(credits) || credits < RECOVERY_BOND_MIN_CREDITS || credits > RECOVERY_BOND_MAX_CREDITS) {
    throw new Error(`bondRecovery: the bond must be a whole number of credits from ${RECOVERY_BOND_MIN_CREDITS} to ${RECOVERY_BOND_MAX_CREDITS}; got ${String(credits)}.`);
  }
  if (typeof newPublicKey !== 'string' || newPublicKey === '') throw new Error('bondRecovery: give the recovery\'s new public key.');
  return {payer: {$stream: payer, domain: RECOVERY_DOMAINS.bond, keyHash: hex(newPublicKey), target, credits, notAfter: now + RECOVERY_BOND_HOLD_MS - 5 * 60 * 1000}};
}

/** `releaseBond`, signed by the payer: gives an untaken bond hold back. */
export function recoveryReleaseBondInput(payer: string) {
  return {payer: {$stream: payer}};
}

/** `start`, self-signed by the new key (`$selfsign`, signature under `otk`), naming the payer whose hold it takes. */
export function recoveryStartInput(newPublicKey: string, type: string, target: string, payer: string, carryKeys: readonly string[] = []) {
  requirePayerAndTarget('startRecovery', payer, target);
  return {
    i: {otk: {publicKey: newPublicKey, type, target, carryKeys: carryKeys.slice()}},
    o: {target: {$stream: target}, payer: {$stream: payer}},
  };
}

/** What a guardian's approval names. */
export interface RecoveryApproveArgs {
  guardian: string;
  record: string;
  /** The record's new public key, as stored on the record (`newKey.public`). */
  newPublicKey: string;
  target: string;
  /** The record's `carryKeys`. */
  carryKeys?: readonly string[];
  /** The guardian's withdraw count on the record (`recoveryEpochOf`). */
  epoch: number;
  /** ms since epoch; the statement expires RECOVERY_STATEMENT_TTL_MS later. */
  now: number;
}

/**
 * `approve`, signed by the guardian: the statement, and `body`, the hash the contract stores for this approval.
 * (The contract's guardian `withdraw` is not offered by this SDK: decision 2026-12-07, 5.)
 */
export function recoveryApproveInput(a: RecoveryApproveArgs) {
  const statement = {
    $stream: a.guardian,
    domain: RECOVERY_DOMAINS.approve,
    record: a.record,
    newKey: hex(a.newPublicKey),
    target: a.target,
    carryKeys: recoveryCarryKeysHash(a.carryKeys ?? []),
    epoch: a.epoch,
    expiresAt: iso(a.now + RECOVERY_STATEMENT_TTL_MS),
  };
  const body = hex(JSON.stringify([a.guardian, statement.domain, statement.record, statement.newKey, statement.target, statement.carryKeys, statement.epoch, statement.expiresAt]));
  return {i: {guardian: statement}, o: {record: {$stream: a.record}, target: {$stream: a.target}}, body};
}

/** `cancel` (the owner's veto), signed by the target's single stake-100 key. */
export function recoveryCancelInput(owner: string, record: string) {
  return {i: {owner: {$stream: owner}}, o: {record: {$stream: record}}};
}

/** `finalize`, signed by the new key on the record stream, once `finalAt` has passed. */
export function recoveryFinalizeInput(record: string, target: string) {
  return {i: {record: {$stream: record}}, o: {target: {$stream: target}}};
}

/** `expire`, signed by the new key on the record stream, once a record still awaiting approvals is past `expiresAt`. */
export function recoveryExpireInput(record: string, target: string) {
  return {i: {record: {$stream: record}}, o: {target: {$stream: target}}};
}

/** One unsigned Varnir.Recovery transaction body, fields in the order the drill sends them. `contract` is `<id>@<version>`. */
export function recoveryTxBody(contract: string, namespace: string, entry: string, i: Record<string, unknown>, o: Record<string, unknown> | undefined, expire: number) {
  return {$namespace: namespace, $contract: contract, $entry: entry, $expire: expire, $i: i, ...(o ? {$o: o} : {})};
}

// ── what the ledger stores ─────────────────────────────────────────────────

/** The `recovery` block on an identity's state. */
export interface RecoveryConfig {
  /** `identity-v1` for a configuration of the current contract; absent for an old emailed-code one or a disabled one. */
  scheme?: string;
  /** Guardian identity ids. */
  guardians?: string[];
  threshold?: number;
  guardianCount?: number;
  version: number;
  /** The umid of the setup or update that made this version: an acknowledgement names it. */
  setupUmid?: string;
  /** Guardian id to the config version it acknowledged. */
  acks?: Record<string, number>;
  /** A change staged by `updateRecovery` or `disableRecovery`, applied once `effectiveAt` passes (frozen while a recovery is active). */
  pending?: {guardians?: string[]; threshold?: number; guardianCount?: number; disable?: boolean; effectiveAt: string; umid?: string};
  /** The open recovery record's id. */
  active?: string;
  /** True while a recovery has met its threshold and is in its 48-hour wait. */
  frozen?: boolean;
  lastClosedAt?: string;
  /** Set only on an old emailed-code configuration, which the contract no longer accepts. */
  enabled?: boolean;
}

/** One guardian's approval on a record. */
export interface RecoveryApproval {
  at: string;
  umid: string;
  /** The hash of the key that signed it. */
  key: string;
  /** What a withdraw must name. */
  body: string;
  expiresAt: string;
}

/** A recovery record: the stream `startRecovery` creates, owned by the new key. */
export interface RecoveryRecord {
  id: string;
  scheme: string;
  target: string;
  newKey: {public: string; type: string};
  newIdentity: string;
  carryKeys: string[];
  status: 'awaiting-approvals' | 'waiting' | 'completed' | 'cancelled' | 'expired';
  startedAt: string;
  expiresAt: string;
  thresholdMetAt?: string;
  finalAt?: string;
  guardians: string[];
  threshold: number;
  guardianCount: number;
  configVersion: number;
  approvals: Record<string, RecoveryApproval>;
  /** Guardian id to its withdraw count: the epoch its next approval must name. */
  withdrawals: Record<string, number>;
  bond: {payer: string; credits: number; keyHash: string; holdUmid: string; takenAt: string; outcome?: 'burnt' | 'refunded'; burnt?: number; refunded?: number};
  closedAt?: string;
  closedReason?: string;
}

/** Whether `config` is a guardian configuration the current contract accepts. */
export function isRecoveryConfigured(config: RecoveryConfig | null | undefined): config is RecoveryConfig & {scheme: string; guardians: string[]; threshold: number} {
  return !!config && config.scheme === RECOVERY_SCHEME && Array.isArray(config.guardians);
}

/**
 * The configuration in force at `now`, as the contract's `effective()` reads it: a staged change whose `effectiveAt`
 * has passed is applied (unless a recovery is active), starting a new version with no acknowledgements. An
 * acknowledgement must name this version and its `setupUmid`, even before the next owner transaction writes it.
 */
export function effectiveRecoveryConfig(config: RecoveryConfig | null | undefined, now: number): RecoveryConfig | null {
  if (!config) return null;
  if (!isRecoveryConfigured(config) || !config.pending || config.active) return config;
  if (now < new Date(config.pending.effectiveAt).getTime()) return config;
  const pending = config.pending;
  const base: RecoveryConfig = {version: (config.version || 0) + 1};
  if (config.lastClosedAt) base.lastClosedAt = config.lastClosedAt;
  if (pending.disable === true) return base;
  if (!Array.isArray(pending.guardians) || !Number.isInteger(pending.threshold)) {
    const kept = {...config};
    delete kept.pending;
    return kept;
  }
  return {
    ...base,
    scheme: RECOVERY_SCHEME,
    guardians: pending.guardians.slice(),
    threshold: pending.threshold,
    guardianCount: pending.guardians.length,
    setupUmid: pending.umid,
    acks: {},
  };
}

/**
 * Guardians that acknowledged the configuration's current version. A wallet shows the identity as protected only once
 * at least `threshold` of them have (plan 3.2): acknowledging is not required for approvals to count, but it shows
 * the guardian's key works and that it agreed.
 */
export function acknowledgedGuardians(config: RecoveryConfig | null | undefined): string[] {
  if (!isRecoveryConfigured(config)) return [];
  const acks = config.acks ?? {};
  // `g in acks` first: with no `version` on the config, a guardian with no ack must not match `undefined`.
  return config.guardians.filter((g) => Object.prototype.hasOwnProperty.call(acks, g) && acks[g] === config.version);
}

/** Whether at least `threshold` guardians acknowledged the current version (see acknowledgedGuardians). */
export function isRecoveryProtected(config: RecoveryConfig | null | undefined): boolean {
  return isRecoveryConfigured(config) && acknowledgedGuardians(config).length >= config.threshold;
}

/** The epoch a guardian's next approval must name: its withdraw count on the record, absent or malformed = 0. */
export function recoveryEpochOf(record: {withdrawals?: Record<string, unknown>} | null | undefined, guardian: string): number {
  const n = record && record.withdrawals ? record.withdrawals[guardian] : undefined;
  return Number.isInteger(n) && (n as number) > 0 ? (n as number) : 0;
}

/** How a bond of `credits` is split when the recovery completes: `refund` is added to the recovered account, `burnt` is destroyed. */
export function recoveryBondSplit(credits: number): {refund: number; burnt: number} {
  const refund = Math.floor((credits * RECOVERY_BOND_REFUND_PERCENT) / 100);
  return {refund, burnt: credits - refund};
}

// ── the contract's refusals, in plain words ─────────────────────────────────

/**
 * Each kind: the contract text that identifies it (a substring of the refusal; every one is pinned against both
 * contract trees in a monorepo-only test) and the reason to show a person.
 */
export const RECOVERY_REFUSALS = {
  alreadySetUp: {match: ['Recovery setup - already set up'], reason: 'Recovery is already set up on this identity. Change the guardians with an update instead.'},
  notSetUp: {match: ['recovery is not set up'], reason: 'Recovery is not set up on this identity.'},
  emailedCodeConfig: {match: ["emailed-code guardians are no longer supported"], reason: 'This identity still has the old email guardians, which no longer work. The owner must set up guardian identities.'},
  emailRefused: {match: ['email fields are refused'], reason: 'Guardians are Varnir identities. An email address is never accepted.'},
  invalidGuardianSet: {
    match: ['Recovery setup - between', 'Recovery setup - each guardian', 'Recovery setup - duplicate guardian', 'Recovery setup - the owner cannot guard itself', 'Recovery setup - threshold must be', 'Recovery setup - scheme must be', 'Recovery setup - unknown field'],
    reason: `Choose ${RECOVERY_MIN_GUARDIANS} to ${RECOVERY_MAX_GUARDIANS} different guardian identities, not your own, and a threshold from ${RECOVERY_MIN_THRESHOLD} to the number of guardians minus 1.`,
  },
  guardianNotEligible: {match: ['Recovery - guardian '], reason: 'One of the guardians cannot act as a guardian (not an ordinary identity with one owner key, recovered, frozen or a Varnir service). Choose another.'},
  guardianKey: {match: ['a guardian signs with its single stake-100 owner key alone'], reason: "A guardian must sign with its own owner key. Agent, scoped and co-sign keys can't."},
  ownerKey: {match: ["Recovery cancel - requires the identity's single live stake-100 owner key", "Recovery - requires the identity's stake-100 owner key"], reason: 'Only the identity\'s owner key can do this.'},
  recoveryActive: {match: ['a recovery is already active on this identity', 'refused while a recovery is active'], reason: 'A recovery is already in progress on this identity.'},
  cooldown: {match: ['cooldown: wait 24h'], reason: 'A recovery closed less than 24 hours ago. Try again after the 24-hour cooldown.'},
  frozen: {match: ['Identity frozen - a social recovery is in its 48h waiting period'], reason: 'This identity is frozen while a recovery is in its 48-hour wait.'},
  configChanged: {match: ['Recovery acknowledge - the configuration is now version', 'Recovery acknowledge - setupUmid does not name'], reason: "The owner's guardian list has changed. Read it again and acknowledge the current version."},
  alreadyAcknowledged: {match: ['already acknowledged at this version'], reason: 'You have already acknowledged this guardian list.'},
  notGuardian: {match: ['Recovery approve - not a guardian of this recovery', 'Recovery acknowledge - not a guardian of this identity'], reason: 'This identity is not one of the guardians.'},
  noBondConfigured: {match: ['Recovery bond - no bond amount is configured', 'Recovery start - recovery is not configured (no bond amount)'], reason: 'Recovery is not open on this network yet: no bond amount is set.'},
  bondAmountChanged: {match: ['Recovery bond - the bond in force is', "Recovery start - the payer's bond is not the"], reason: 'The bond amount has changed. Read it again; release the old hold if there is one, then bond again.'},
  bondRequestExpired: {match: ['Recovery bond - the signed request has expired', 'Recovery bond - notAfter is too far ahead'], reason: 'The bond request expired before it reached the ledger. Sign it again.'},
  bondHoldOpen: {match: ['a bond hold is already open'], reason: 'The payer already holds a bond. Release it before holding another.'},
  bondKeyUsed: {match: ['a recovery already took a bond for that key'], reason: 'A recovery already used a bond for this key. Make a fresh key.'},
  noBondHold: {match: ['the payer holds no recovery bond', 'Recovery releaseBond - no bond hold is open'], reason: 'The payer holds no bond. The payer must hold the bond before the recovery starts.'},
  bondMismatch: {match: ["the payer's bond is bound to another key", "the payer's bond is bound to another target"], reason: "The payer's bond is for another key or another identity. Release it and bond again."},
  bondHoldExpired: {match: ["the payer's bond hold has expired"], reason: "The payer's bond hold has expired (it lasts one hour). Release it and bond again."},
  payerIsTarget: {match: ['the payer cannot be the identity being recovered'], reason: 'The payer must be a different identity from the one being recovered.'},
  memberPayer: {match: ['the payer belongs to a tenancy; only a hub identity can pay a recovery bond'], reason: 'The payer belongs to a tenancy. Only a Varnir identity outside a tenancy can pay a recovery bond.'},
  notEnoughCredits: {match: ['Credits - not enough credits'], reason: 'The payer does not have enough credits for the bond.'},
  keyHasIdentity: {match: ['that key already has an identity'], reason: 'This key already has an identity. Make a fresh key for the recovery and never onboard it.'},
  carryKeys: {match: ['Recovery start - carryKeys'], reason: "The keys to carry over are not valid: name only the identity's own non-owner keys, including every co-sign key and the treasury key."},
  statementExpired: {match: ['the signed statement has expired', 'expiresAt is more than 1 hour ahead', 'expiresAt must be an ISO time'], reason: 'The signed statement expired before it reached the ledger. Sign it again.'},
  alreadyApproved: {match: ['Recovery approve - this guardian already approved'], reason: 'This guardian has already approved this recovery.'},
  sameSigningKey: {match: ['that signing key already approved for another guardian'], reason: 'The same key already approved as another guardian. Each guardian must use its own key.'},
  oldEpoch: {match: ['Recovery approve - the statement names epoch'], reason: 'This approval was signed before the guardian withdrew. Sign a new approval.'},
  statementMismatch: {
    match: ['the statement names another record', 'the statement or $o.target names another target', 'the statement names another new key', 'the statement names other carried keys', 'the statement names another approval', "$o.owner is not the identity named in the statement"],
    reason: 'The signed statement does not match the recovery on the ledger. Read the recovery again and sign afresh.',
  },
  notAwaiting: {match: ["the threshold is met; only the owner's cancel can stop this recovery now"], reason: 'Enough guardians have approved. Only the owner can stop this recovery now.'},
  noApproval: {match: ['this guardian has no approval to withdraw'], reason: 'This guardian has no approval to withdraw.'},
  sessionExpired: {match: ['session expired; submit an expire transaction'], reason: 'This recovery has passed its 7 days and can only be closed as expired.'},
  notExpired: {match: ['Recovery expire - not expired'], reason: 'This recovery has not expired yet.'},
  notWaiting: {match: ['Recovery finalize - record is not waiting'], reason: 'This recovery is not in its waiting period, so it cannot be completed.'},
  finalAtNotReached: {match: ['Recovery finalize - finalAt has not been reached'], reason: 'The 48-hour wait has not ended yet.'},
  recordNotOpen: {match: ['record is not open', 'is not a guardian-key recovery record', "Recovery - not this identity's active recovery"], reason: 'This recovery is closed or is not the active recovery of that identity.'},
  removedEntry: {match: ['was removed with the emailed codes'], reason: 'Emailed recovery codes are gone. Guardians approve with their own Varnir keys.'},
} as const satisfies Record<string, {match: readonly string[]; reason: string}>;

export type RecoveryRefusalKind = keyof typeof RECOVERY_REFUSALS;

/**
 * The plain reason for a Varnir.Recovery refusal, or null when `error` is not one. Takes the error the client threw
 * (a `LedgerRejection`) or its message. The first matching kind wins, in RECOVERY_REFUSALS order.
 */
export function recoveryRefusal(error: unknown): {kind: RecoveryRefusalKind; reason: string; message: string} | null {
  const message = typeof error === 'string' ? error : error instanceof Error ? error.message : '';
  if (!message) return null;
  for (const kind of Object.keys(RECOVERY_REFUSALS) as RecoveryRefusalKind[]) {
    const r = RECOVERY_REFUSALS[kind];
    if (r.match.some((m) => message.includes(m))) return {kind, reason: r.reason, message};
  }
  return null;
}
