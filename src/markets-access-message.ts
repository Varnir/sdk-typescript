/**
 * The text a user signs (as a Varnir signed message, signed-message.ts) to join an operator's prediction markets, or to
 * leave them. One definition for the tenant gateway (which rebuilds and checks it) and the scanner (which signs it).
 *
 * It says in plain words what signing does, naming the operator as the page showed it, and starts with a fixed tag
 * line (MARKETS_ACCESS_JOIN_PREFIX / MARKETS_ACCESS_LEAVE_PREFIX) so a wallet can recognise such a request and show it
 * plainly before signing (a wallet-ui follow-up). The tenant id binds it to one operator; the nonce and time make it a
 * one-time request. A join can never be replayed as a leave, nor the other way round: the texts differ.
 */
export const MARKETS_ACCESS_JOIN_PREFIX = 'Markets access: join\n';
export const MARKETS_ACCESS_LEAVE_PREFIX = 'Markets access: leave\n';
/** An operator name as a brand may spell it (Varnir.Tenants brand.name): 1 to 32 letters, digits, spaces or . & ' - */
export const MARKETS_OPERATOR_NAME = /^[A-Za-z0-9 .&'-]{1,32}$/;

export interface MarketsAccessFields {
  operator: string;
  tenant: string;
  identity: string;
  nonce: string;
  at: number;
}

export function marketsAccessMessage(r: MarketsAccessFields, action: 'join' | 'leave' = 'join'): string {
  const words =
    action === 'leave'
      ? `${MARKETS_ACCESS_LEAVE_PREFIX}Leave ${r.operator} markets: stop showing my activity on its scanner.`
      : `${MARKETS_ACCESS_JOIN_PREFIX}Join ${r.operator} markets and show my activity on its scanner.`;
  return `${words}\ntenant: ${r.tenant}\nidentity: ${r.identity}\nnonce: ${r.nonce}\ntime: ${r.at}`;
}
