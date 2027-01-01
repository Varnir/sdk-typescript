/**
 * "This account can trade" (Varnir.CryptoTransfer's `tradingconfig`): reading the identity's `trading` setting as
 * Varnir.Swap and Varnir.Markets read it. No I/O; `VarnirClient.getTrading`/`setTrading` do the reads and writes.
 */
import {readWithdrawalHoldSetting} from './withdrawal-hold.js';

/** How long turning trading on takes: the contract's TRADINGDELAYMS. */
export const TRADING_ENABLE_DELAY_MS = 24 * 60 * 60 * 1000;

export interface TradingSetting {
  /** Whether the account can trade right now. */
  on: boolean;
  /** What was last asked for. True with `on` false: a turn-on is waiting for `enableAt`, and can still be stopped. */
  enabled: boolean;
  /** When a pending turn-on takes effect (ISO). Absent once it has, and when nothing is pending. */
  enableAt?: string;
}

/**
 * The setting off an identity stream document. With nothing stored, an account trades unless new-recipient protection
 * is on. A stored setting decides alone, and one that can't be read is off.
 */
export function readTradingSetting(stream: unknown, now: number = Date.now()): TradingSetting {
  const doc = stream && typeof stream === 'object' ? (stream as Record<string, unknown>) : {};
  const trading = doc.trading as {enabled?: unknown; enableAt?: unknown} | null | undefined;
  if (trading === undefined || trading === null) {
    const on = !protectionOn(doc, now);
    return {on, enabled: on};
  }
  if (trading.enabled !== true) return {on: false, enabled: false};
  if (trading.enableAt === undefined) return {on: true, enabled: true};
  const enableAtMs = typeof trading.enableAt === 'string' ? Date.parse(trading.enableAt) : NaN;
  if (!Number.isFinite(enableAtMs)) return {on: false, enabled: false};
  if (now >= enableAtMs) return {on: true, enabled: true};
  return {on: false, enabled: true, enableAt: new Date(enableAtMs).toISOString()};
}

/** The contracts' holdProtectionOn: a turn-off whose time can't be read has not happened. */
function protectionOn(doc: Record<string, unknown>, now: number): boolean {
  const disableAt = (doc.withdrawHold as {disableAt?: unknown} | null | undefined)?.disableAt;
  if (typeof disableAt === 'string' && Number.isNaN(Date.parse(disableAt))) return true;
  return readWithdrawalHoldSetting(doc, now).enabled;
}
