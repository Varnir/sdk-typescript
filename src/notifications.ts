/**
 * The owner's "needs you" list (the notification-area design, phase 1): items DERIVED from state the
 * ledger (and the scanner's existing holds route) already holds; every client and this SDK compute the same list from
 * the same reads. Phase 3 adds the few STORED notices the ledger cannot give by lookup (a guardian's recovery request,
 * being named a guardian), read through the caller's signed `notices` read. Pure derivation here; `VarnirClient.listNotifications` does the
 * reads and calls `collectNotifications`.
 *
 * An item carries ids, times and amounts only, never words: each client builds its wording from `kind` and `facts`
 * with the shared notification catalogue (the wallet's notifications/catalogue.ts `inboxCopy`).
 *
 * `incomplete` names every source that could not be read. A failed read is reported there and NEVER shown as
 * "nothing needs you": a wallet must say "couldn't check" rather than an empty all-clear.
 */
import {effectiveRecoveryConfig, isRecoveryConfigured, type RecoveryConfig, type RecoveryRecord} from './recovery.js';
import {readTradingSetting} from './trading.js';
import {readWithdrawalHoldSetting} from './withdrawal-hold.js';

/** `action`: needs you now. `security`: worth knowing, about your account's safety. `info`: everything else. */
export type NotificationTier = 'action' | 'security' | 'info';

/** The catalogue types this list derives (a subset of the notification catalogue's ids). */
export type NotificationKind =
  | 'recovery.started'
  | 'recovery.ready'
  | 'recovery.config_changed'
  | 'approval.needed'
  | 'withdrawal.held'
  | 'withdrawal.protection_off'
  | 'trading.turning_on'
  | 'plan.reminder'
  | 'alerts.change_pending'
  | 'alerts.no_channel'
  | 'recovery.guardian_request'
  | 'recovery.guardian_named';

/** The reads behind the list; each one that fails is named in `incomplete`. */
export type NotificationSource = 'identity' | 'approvals' | 'recovery' | 'holds' | 'alerts' | 'notices';

export type NotificationFactValue = string | number | boolean | null;

export interface NotificationItem {
  /** Stable across polls: kind plus the source's id, so a client de-duplicates and keeps read state on it. */
  id: string;
  kind: NotificationKind;
  /** Whose list it is in. */
  identity: string;
  tier: NotificationTier;
  /** The ledger stream or umid the item comes from, so anyone can check it. */
  source: {ledger: string};
  /** ISO time of the source on the ledger, when known. */
  at: string | null;
  /** ISO time it stops needing you (a record's expiry, a proposal's expiry, a hold's end). */
  expiresAt?: string;
  /** The wallet path that deals with it (web paths; each client maps them to its own screens). */
  route: string;
  /** What the wording is built from. Ids, times, counts and amounts only. */
  facts: Record<string, NotificationFactValue>;
}

export interface NotificationList {
  items: NotificationItem[];
  /** Always null in this phase: the derived list is bounded and needs no paging. */
  cursor: string | null;
  /** Sources that could not be read. Non-empty means the list may be missing items. */
  incomplete: NotificationSource[];
}

export interface ListNotificationsOptions {
  /** Only these kinds. */
  kinds?: NotificationKind[];
  /** Include `info` items (default true). */
  includeInfo?: boolean;
  /**
   * The owner's alert settings, for `alerts.change_pending` and `alerts.no_channel`. They are read with a request
   * signed by the owner key (GET /api/users/:id/notifications), which a read-only client cannot make, so the caller
   * supplies the read. Absent: not read and not reported. Null: the identity has no settings stored.
   */
  alertSettings?: () => Promise<AlertSettingsState | null>;
  /**
   * The identity's stored notices (phase 3): what a wallet cannot derive, a recovery request to a guardian and being
   * named a guardian. Read with a request signed by the owner key (GET /api/users/:id/inbox), so the caller supplies
   * the read, as for alertSettings. Absent: not read and not reported.
   */
  notices?: () => Promise<StoredNotice[]>;
}

/** One stored notice, as GET /api/users/:id/inbox returns it: ids and times only. Times in ms. */
export interface StoredNotice {
  kind: 'recovery.guardian_request' | 'recovery.guardian_named';
  /** The recovery record id (a request) or the ledger event key of the set-up or change (named). */
  source: string;
  /** The account the notice is about: the recovery's target, or the owner that named this identity. */
  subject: string;
  at: number;
  expiresAt: number;
}

/**
 * What the list needs from the owner's alert settings (the scanner's settings view, reduced): a staged change that
 * weakens the security alerts (24-hour delay), and which channels reach the owner outside the wallet.
 */
export interface AlertSettingsState {
  /** The staged change, or null. Times in ms. */
  pendingChange: {requestedAt: number; effectiveAt: number} | null;
  /** Registered phone installs; null when not known. */
  pushDevices: number | null;
  telegramLinked: boolean;
  /** A confirmed address while the scanner's email is switched on. */
  emailConfirmed: boolean;
}

/** One proposal summary on the identity's `pendingTreasury`, as the contract writes it. */
export interface PendingTreasurySummary {
  umid?: string;
  network?: string;
  token?: string;
  amount?: string;
  to?: string;
  at?: string;
}

/** What a proposal read must say for the list (TransferProposal's fields). */
export interface ProposalState {
  approvedBy: string | null;
  voidedBy: string | null;
  expiresAt: string | null;
  isExpired: boolean;
}

/** A held payment, as GET /api/users/:id/holds returns it (the scanner's copy of the ledger's hold). */
export interface HeldPayment {
  id: string;
  kind: 'l1' | 'l2';
  network: string | null;
  token: string | null;
  amount: string | null;
  to: string | null;
  /** ms since the epoch. */
  until: number;
  state: string;
}

/** How long "your guardian change took effect" stays in the list after it did. */
export const APPLIED_CHANGE_SHOWN_MS = 7 * 24 * 60 * 60 * 1000;
/** Plan renewal reminders start this long before the period ends (minigate plan-reminder-driver REMINDER_LEAD_MS). */
export const PLAN_REMINDER_LEAD_MS = 7 * 24 * 60 * 60 * 1000;
/** A lapsed plan is shown this long after its period ended (minigate LAPSE_NOTE_WINDOW_MS). */
export const PLAN_LAPSE_SHOWN_MS = 3 * 24 * 60 * 60 * 1000;
/** Varnir.Plans' period length (minigate PERIOD_MS). */
const PLAN_PERIOD_MS = 30 * 24 * 60 * 60 * 1000;

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

function str(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null;
}

// ── recovery ──────────────────────────────────────────────────────────────

/**
 * The open recovery against `identity` (from its `recovery.active` and the record) and a staged guardian change,
 * pending or recently taken effect. `config` is the stored block (getRecoveryConfig); `record` the active record's
 * read, or null when there is none.
 */
export function recoveryNotifications(
  identity: string,
  config: RecoveryConfig | null,
  record: RecoveryRecord | null,
  now: number,
): NotificationItem[] {
  const out: NotificationItem[] = [];
  if (!config) return out;

  if (config.active && record && record.id === config.active && record.target === identity) {
    const base = {
      identity,
      source: {ledger: record.id},
      at: str(record.startedAt),
      route: `/recovery/${encodeURIComponent(record.id)}`,
    };
    const approvals = Object.keys(record.approvals ?? {}).filter((g) => record.guardians.includes(g)).length;
    if (record.status === 'awaiting-approvals') {
      out.push({
        ...base,
        id: `recovery.started:${record.id}`,
        kind: 'recovery.started',
        tier: 'action',
        ...(str(record.expiresAt) ? {expiresAt: record.expiresAt} : {}),
        facts: {record: record.id, approvals, threshold: record.threshold},
      });
    } else if (record.status === 'waiting') {
      out.push({
        ...base,
        id: `recovery.ready:${record.id}`,
        kind: 'recovery.ready',
        tier: 'action',
        ...(str(record.finalAt) ? {expiresAt: record.finalAt} : {}),
        facts: {record: record.id, approvals, threshold: record.threshold, finalAt: str(record.finalAt)},
      });
    }
  }

  const pending = config.pending;
  const effectiveMs = pending ? Date.parse(pending.effectiveAt) : NaN;
  if (pending && isRecoveryConfigured(config) && Number.isFinite(effectiveMs)) {
    const ref = str(pending.umid) ?? pending.effectiveAt;
    const change = pending.disable === true ? 'disable' : 'update';
    const counts = {
      guardianCount: Array.isArray(pending.guardians) ? pending.guardians.length : null,
      threshold: Number.isInteger(pending.threshold) ? (pending.threshold as number) : null,
    };
    // A staged change waits while a recovery is open (the contract freezes it), so "past effectiveAt" with an open
    // recovery is still pending, not applied.
    if (now < effectiveMs || config.active) {
      out.push({
        id: `recovery.config_changed:staged:${ref}`,
        kind: 'recovery.config_changed',
        identity,
        tier: 'security',
        source: {ledger: str(pending.umid) ?? identity},
        at: null,
        expiresAt: pending.effectiveAt,
        route: '/wallet/recovery',
        facts: {state: 'staged', change, effectiveAt: pending.effectiveAt, frozen: !!config.active, ...counts},
      });
    } else if (now - effectiveMs < APPLIED_CHANGE_SHOWN_MS && effectiveRecoveryConfig(config, now) !== config) {
      // Applied lazily by the contract, with no event: the read shows it due, so it has taken effect.
      out.push({
        id: `recovery.config_changed:applied:${ref}`,
        kind: 'recovery.config_changed',
        identity,
        tier: 'info',
        source: {ledger: str(pending.umid) ?? identity},
        at: pending.effectiveAt,
        route: '/wallet/recovery',
        facts: {state: 'applied', change, effectiveAt: pending.effectiveAt, frozen: false, ...counts},
      });
    }
  }
  return out;
}

// ── treasury approvals ────────────────────────────────────────────────────

/**
 * A proposal waiting for an approving key. `proposal` is the proposal stream's read (the truth: a confirm or void that
 * could not clear the identity's summary must not show as work to do), or `undefined` / `null` when that read failed or
 * found nothing while the identity's `pendingTreasury` still lists it (a node behind, or an `{error}` answer, reads the
 * same as no stream) - then the summary alone is shown, and the caller reports the list incomplete.
 */
export function approvalNotification(
  identity: string,
  id: string,
  summary: PendingTreasurySummary,
  proposal: ProposalState | null | undefined,
): NotificationItem | null {
  if (proposal && (proposal.approvedBy || proposal.voidedBy)) return null;
  const expired = proposal ? proposal.isExpired : false;
  return {
    id: `approval.needed:${id}`,
    kind: 'approval.needed',
    identity,
    // An expired proposal can no longer be approved: shown so it can be voided, but nothing is urgent.
    tier: expired ? 'info' : 'action',
    source: {ledger: id},
    at: str(summary.at),
    ...(proposal && str(proposal.expiresAt) ? {expiresAt: proposal.expiresAt as string} : {}),
    route: '/wallet/approvals',
    facts: {
      proposal: id,
      network: str(summary.network),
      token: str(summary.token),
      amount: str(summary.amount),
      to: str(summary.to),
      expired,
    },
  };
}

// ── held payments ─────────────────────────────────────────────────────────

/** A payment still held by new-recipient protection: cancel it if it wasn't you. */
export function holdNotifications(identity: string, holds: HeldPayment[], now: number): NotificationItem[] {
  const out: NotificationItem[] = [];
  for (const h of holds) {
    if (!h || typeof h.id !== 'string' || h.state !== 'held' || !Number.isFinite(h.until) || h.until <= now) continue;
    out.push({
      id: `withdrawal.held:${h.id}`,
      kind: 'withdrawal.held',
      identity,
      tier: 'action',
      source: {ledger: h.id},
      at: null,
      expiresAt: iso(h.until),
      route: `/hold/${encodeURIComponent(h.id)}`,
      facts: {hold: h.id, kind: h.kind, network: h.network, token: h.token, amount: h.amount, to: h.to, until: iso(h.until)},
    });
  }
  return out;
}

// ── stored notices (guardian side) ───────────────────────────────────────

const HEX64 = /^[0-9a-f]{64}$/;
const EVENT_KEY = /^[A-Za-z0-9|:,._-]{1,200}$/;

/**
 * The stored notices as items: a recovery that asks this identity, as a guardian, to approve (an action item opening the
 * record's page, until the record would expire or the scanner clears it on close), and being named a guardian (a
 * security item opening the acknowledge page). Expired or malformed rows are dropped; ids are checked before they go
 * into a route.
 */
export function noticeNotifications(identity: string, notices: StoredNotice[], now: number): NotificationItem[] {
  const out: NotificationItem[] = [];
  for (const n of notices) {
    if (!n || typeof n !== 'object' || !Number.isFinite(n.expiresAt) || n.expiresAt <= now || !Number.isFinite(n.at)) continue;
    if (typeof n.subject !== 'string' || !HEX64.test(n.subject)) continue;
    if (n.kind === 'recovery.guardian_request' && typeof n.source === 'string' && HEX64.test(n.source)) {
      out.push({
        id: `recovery.guardian_request:${n.source}`,
        kind: 'recovery.guardian_request',
        identity,
        tier: 'action',
        source: {ledger: n.source},
        at: iso(n.at),
        expiresAt: iso(n.expiresAt),
        route: `/recovery/${n.source}`,
        facts: {record: n.source, target: n.subject},
      });
    } else if (n.kind === 'recovery.guardian_named' && typeof n.source === 'string' && EVENT_KEY.test(n.source)) {
      out.push({
        id: `recovery.guardian_named:${n.source}`,
        kind: 'recovery.guardian_named',
        identity,
        tier: 'security',
        source: {ledger: n.subject},
        at: iso(n.at),
        expiresAt: iso(n.expiresAt),
        route: `/guardian/${n.subject}`,
        facts: {target: n.subject},
      });
    }
  }
  return out;
}

// ── new-recipient protection ─────────────────────────────────────────────

/**
 * A pending turn-off of new-recipient protection, from the identity's own `withdrawHold` (Varnir.CryptoTransfer
 * holdconfig: `enabled: false` with a `disableAt` still ahead). It needs the owner now: if it wasn't them, turning it
 * back on before `disableAt` keeps every new recipient held. Derived from the ledger, so it shows even when the
 * gateway's push of the turn-off never reached the scanner. Nothing once it has taken effect or was undone.
 */
export function protectionOffNotifications(identity: string, stream: Record<string, unknown>, now: number): NotificationItem[] {
  const wh = stream.withdrawHold as {enabled?: unknown; disableAt?: unknown} | null | undefined;
  if (!wh || typeof wh !== 'object' || wh.enabled !== false || typeof wh.disableAt !== 'string') return [];
  const disableAtMs = Date.parse(wh.disableAt);
  if (!Number.isFinite(disableAtMs) || now >= disableAtMs) return [];
  const disableAt = iso(disableAtMs);
  return [
    {
      id: `withdrawal.protection_off:${disableAt}`,
      kind: 'withdrawal.protection_off',
      identity,
      tier: 'action',
      source: {ledger: identity},
      at: null,
      expiresAt: disableAt,
      route: '/wallet/security',
      facts: {state: 'pending', disableAt},
    },
  ];
}

// ── "This account can trade" ─────────────────────────────────────────────

/**
 * A pending turn-on of trading, from the identity's own `trading` setting: it needs the owner now, because once it
 * applies whoever holds the key can trade the balance away. Derived from the ledger, so an owner with no phone,
 * Telegram or email sees it on opening the wallet. Nothing once it has taken effect or was stopped.
 */
export function tradingNotifications(identity: string, stream: Record<string, unknown>, now: number): NotificationItem[] {
  const {enableAt} = readTradingSetting(stream, now);
  if (!enableAt) return [];
  const umid = str((stream.trading as {id?: unknown}).id);
  return [
    {
      id: `trading.turning_on:${umid ?? enableAt}`,
      kind: 'trading.turning_on',
      identity,
      tier: 'action',
      source: {ledger: umid ?? identity},
      at: null,
      expiresAt: enableAt,
      route: '/wallet/security',
      facts: {state: 'pending', enableAt},
    },
  ];
}

// ── plan ──────────────────────────────────────────────────────────────────

const PAID = new Set(['lite', 'hobbyist', 'trader']);

/**
 * The plan reminder the gateway used to email (minigate plan-reminder-driver.ts): a paid plan within 7 days of its end
 * with no renewal recorded, or one that ended without renewing in the last 3 days. Reads the identity's `plan` and
 * `credits.balance`. The stored plan is rolled forward the way the contract does lazily (a renewed period becomes the
 * next one), so a quiet renewed plan is not reported as lapsed.
 */
export function planNotifications(identity: string, stream: Record<string, unknown>, now: number): NotificationItem[] {
  let plan = stream.plan as
    | {tier?: unknown; periodEnd?: unknown; renewal?: {tier?: unknown} | null; autoRenew?: unknown}
    | null
    | undefined;
  for (let guard = 0; guard < 2000; guard++) {
    if (!plan || typeof plan !== 'object' || !PAID.has(plan.tier as string)) return [];
    const end = plan.periodEnd;
    if (typeof end !== 'number' || !Number.isFinite(end) || now < end) break;
    if (!plan.renewal || !PAID.has(plan.renewal.tier as string)) break;
    plan = {tier: plan.renewal.tier, periodEnd: end + PLAN_PERIOD_MS, autoRenew: plan.autoRenew === true, renewal: null};
  }
  if (!plan || typeof plan !== 'object' || plan.renewal) return [];
  const periodEnd = plan.periodEnd as number;
  if (typeof periodEnd !== 'number' || !Number.isFinite(periodEnd)) return [];
  const credits = stream.credits as {balance?: unknown} | undefined;
  const balance = typeof credits?.balance === 'number' ? credits.balance : null;
  const tier = plan.tier as string;
  let stage: 'due' | 'lapsed';
  if (now >= periodEnd) {
    if (now >= periodEnd + PLAN_LAPSE_SHOWN_MS) return [];
    stage = 'lapsed';
  } else if (now >= periodEnd - PLAN_REMINDER_LEAD_MS) {
    stage = 'due';
  } else {
    return [];
  }
  return [
    {
      id: `plan.reminder:${stage}:${periodEnd}`,
      kind: 'plan.reminder',
      identity,
      tier: 'info',
      source: {ledger: identity},
      at: stage === 'lapsed' ? iso(periodEnd) : null,
      ...(stage === 'due' ? {expiresAt: iso(periodEnd)} : {}),
      route: '/wallet/billing',
      facts: {stage, tier, periodEnd: iso(periodEnd), autoRenew: plan.autoRenew === true, balance},
    },
  ];
}

// ── alert settings ────────────────────────────────────────────────────────

/**
 * From the owner's alert settings: a staged change that weakens the held-payment and protection alerts (it needs the
 * owner: cancel it if it wasn't them), and, while new-recipient protection is on, the case where nothing reaches the
 * owner outside the wallet (no phone, no Telegram, no confirmed email), so a held payment by someone else would show
 * only here. `protectionOn` is null when the identity could not be read: then the second is not judged. An unknown
 * device count is not judged either: a nudge must never be a guess.
 */
export function alertSettingsNotifications(
  identity: string,
  settings: AlertSettingsState,
  protectionOn: boolean | null,
  now: number,
): NotificationItem[] {
  const out: NotificationItem[] = [];
  const pending = settings.pendingChange;
  if (pending && Number.isFinite(pending.effectiveAt) && pending.effectiveAt > now) {
    out.push({
      id: `alerts.change_pending:${pending.requestedAt}`,
      kind: 'alerts.change_pending',
      identity,
      tier: 'action',
      source: {ledger: identity},
      at: Number.isFinite(pending.requestedAt) ? iso(pending.requestedAt) : null,
      expiresAt: iso(pending.effectiveAt),
      route: '/wallet/notifications',
      facts: {effectiveAt: iso(pending.effectiveAt)},
    });
  }
  if (
    protectionOn === true &&
    settings.pushDevices === 0 &&
    !settings.telegramLinked &&
    !settings.emailConfirmed
  ) {
    out.push({
      id: 'alerts.no_channel',
      kind: 'alerts.no_channel',
      identity,
      tier: 'action',
      source: {ledger: identity},
      at: null,
      route: '/wallet/notifications',
      facts: {},
    });
  }
  return out;
}

// ── the whole list ────────────────────────────────────────────────────────

/** The reads `collectNotifications` makes. Each throws on a failed read (or, for recovery, on nodes that disagree). */
export interface NotificationReaders {
  identity: string;
  /** The identity's stream document. */
  identityStream(): Promise<unknown>;
  /** One treasury proposal; null when it does not exist. */
  transferProposal(id: string): Promise<ProposalState | null>;
  /** The identity's `recovery` block from agreeing nodes (getRecoveryConfig). */
  recoveryConfig(): Promise<RecoveryConfig | null>;
  /** A recovery record from agreeing nodes (getRecovery). */
  recoveryRecord(id: string): Promise<RecoveryRecord | null>;
  /** The identity's held payments. Absent: not read and not reported. */
  holds?(): Promise<HeldPayment[]>;
  /** The owner's alert settings (ListNotificationsOptions.alertSettings). Absent: not read and not reported. */
  alertSettings?(): Promise<AlertSettingsState | null>;
  /** The identity's stored notices (ListNotificationsOptions.notices). Absent: not read and not reported. */
  notices?(): Promise<StoredNotice[]>;
}

const TIER_ORDER: Record<NotificationTier, number> = {action: 0, security: 1, info: 2};

/** Most urgent first: by tier, then the soonest deadline, then the newest. */
export function sortNotifications(items: NotificationItem[]): NotificationItem[] {
  const deadline = (i: NotificationItem) => (i.expiresAt ? Date.parse(i.expiresAt) : Infinity);
  const at = (i: NotificationItem) => (i.at ? Date.parse(i.at) : 0);
  return items.slice().sort((a, b) => TIER_ORDER[a.tier] - TIER_ORDER[b.tier] || deadline(a) - deadline(b) || at(b) - at(a) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/**
 * Reads every source (in parallel, each on its own) and derives the list. A source that fails is named in
 * `incomplete`; the items from the others are still returned.
 */
export async function collectNotifications(
  readers: NotificationReaders,
  options: ListNotificationsOptions = {},
  now: number = Date.now(),
): Promise<NotificationList> {
  const {identity} = readers;
  const incomplete = new Set<NotificationSource>();
  const items: NotificationItem[] = [];
  // Whether new-recipient protection is on, from the identity read (null: not read).
  let protectionOn: boolean | null = null;
  let alertSettings: AlertSettingsState | null = null;

  const fromIdentity = async () => {
    let stream: unknown;
    try {
      stream = await readers.identityStream();
    } catch {
      incomplete.add('identity');
      incomplete.add('approvals');
      return;
    }
    // Only the gateway's `{notFound: true}` says the identity has no stream (nothing to list). Anything else that is
    // not the stream - a bare string, an `{error}` answered on a 200, an empty body - is a read that failed.
    if (!stream || typeof stream !== 'object' || !('_id' in stream)) {
      if (!(stream && typeof stream === 'object' && (stream as {notFound?: unknown}).notFound === true)) {
        incomplete.add('identity');
        incomplete.add('approvals');
      } else {
        protectionOn = false;
      }
      return;
    }
    const doc = stream as Record<string, unknown>;
    protectionOn = readWithdrawalHoldSetting(doc, now).enabled;
    items.push(...planNotifications(identity, doc, now));
    items.push(...protectionOffNotifications(identity, doc, now));
    items.push(...tradingNotifications(identity, doc, now));
    const pending = doc.pendingTreasury;
    if (!pending || typeof pending !== 'object') return;
    await Promise.all(
      Object.entries(pending as Record<string, PendingTreasurySummary>).map(async ([id, summary]) => {
        let proposal: ProposalState | null | undefined;
        try {
          proposal = await readers.transferProposal(id);
        } catch {
          proposal = undefined;
        }
        // Still listed on the identity but not read as a proposal (a failed read, or a node that has not caught up):
        // shown from the summary, and the list says it could not check.
        if (!proposal) incomplete.add('approvals');
        const item = approvalNotification(identity, id, summary && typeof summary === 'object' ? summary : {}, proposal);
        if (item) items.push(item);
      }),
    );
  };

  const fromRecovery = async () => {
    try {
      const config = await readers.recoveryConfig();
      const record = config?.active ? await readers.recoveryRecord(config.active) : null;
      items.push(...recoveryNotifications(identity, config, record, now));
    } catch {
      incomplete.add('recovery');
    }
  };

  const fromHolds = async () => {
    if (!readers.holds) return;
    try {
      items.push(...holdNotifications(identity, await readers.holds(), now));
    } catch {
      incomplete.add('holds');
    }
  };

  const fromAlerts = async () => {
    if (!readers.alertSettings) return;
    try {
      alertSettings = await readers.alertSettings();
    } catch {
      incomplete.add('alerts');
    }
  };

  const fromNotices = async () => {
    if (!readers.notices) return;
    try {
      items.push(...noticeNotifications(identity, await readers.notices(), now));
    } catch {
      incomplete.add('notices');
    }
  };

  await Promise.all([fromIdentity(), fromRecovery(), fromHolds(), fromAlerts(), fromNotices()]);
  if (alertSettings) items.push(...alertSettingsNotifications(identity, alertSettings, protectionOn, now));

  const kinds = options.kinds ? new Set(options.kinds) : null;
  const includeInfo = options.includeInfo !== false;
  const kept = items.filter((i) => (!kinds || kinds.has(i.kind)) && (includeInfo || i.tier !== 'info'));
  const order: NotificationSource[] = ['identity', 'approvals', 'recovery', 'holds', 'alerts', 'notices'];
  return {items: sortNotifications(kept), cursor: null, incomplete: order.filter((s) => incomplete.has(s))};
}
