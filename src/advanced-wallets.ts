import {advancedFamilyOffered, advancedOffered, type PlanEnvironment} from '@varnir/plan-limits';
import {tryNetworkFacts} from './networks.js';

/**
 * Whether Advanced (MPC) wallets are offered on `networkCode` in `environment`.
 * The one network-aware check wallet-ui, the phone app and the scanner claim
 * route share: the rule itself (which chain families, which environments) is
 * data in @varnir/plan-limits (ADVANCED_FAMILIES, MPC_ENABLED). A network the
 * registry doesn't know is refused.
 */
export function advancedOfferedOn(networkCode: string, environment: PlanEnvironment): boolean {
  return advancedOffered(environment, tryNetworkFacts(networkCode)?.family);
}

/** Whether the network's chain has Advanced wallets at all, in any environment (false for Solana and, for now, Bitcoin). */
export function advancedSupportedOn(networkCode: string): boolean {
  return advancedFamilyOffered(tryNetworkFacts(networkCode)?.family);
}
