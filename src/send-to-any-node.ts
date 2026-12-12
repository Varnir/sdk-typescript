/**
 * POSTs an already-signed transaction directly to the first of a list of
 * chain nodes that answers - the exact pattern every direct-to-node writer
 * in this repo was hand-rolling for itself. This is now the only copy:
 * the scanner's wallet-client.ts kept its own until the
 * commit-vs-errors bug had to be found and fixed twice, which was the
 * argument for sharing it that the duplication itself had not been.
 *
 * Platform-agnostic: only uses global `fetch`/`AbortController`, so it
 * works from Node 18+, a browser, or React Native the same way
 * MinigateTransport already does.
 */

/**
 * A chain node to POST to: either a base URL, or the {protocol, host, port}
 * shape `NodeTarget` already uses. Both, because the SDK's own config holds
 * base-URL strings while scanner-web and wallet-mobile hold targets built
 * from env vars - and neither should have to convert at the call site.
 */
import {VarnirError, classifyRejectionMessage} from './errors.js';

export type NodeAddress = string | {protocol: string; host: string; port: number | string};

function baseUrlOf(node: NodeAddress): string {
  return typeof node === 'string' ? node : `${node.protocol}://${node.host}:${node.port}`;
}

/**
 * A node answered, and the answer was no: the contract's own vote() rejected
 * this transaction (insufficient balance, wallet not owned, ...).
 *
 * Its own type, so a caller can tell it from "no node was reachable" without
 * matching on message text. A subclass of `VarnirError`, so it carries a stable
 * `.code` (classified from the rejection message per core-contract.md section 6)
 * AND is still an `Error` with its `.message` preserved verbatim - existing
 * catches, and `instanceof LedgerRejection`, are unaffected.
 */
export class LedgerRejection extends VarnirError {
  /**
   * True when, within the same sendToAnyNode call, an earlier node failed at
   * the transport level (timeout, dropped connection, unreadable reply)
   * before this node said no. That earlier node may have COMMITTED the
   * transaction and only lost the reply, in which case this "rejection" is
   * the next node refusing a duplicate or a now-stale stream position - the
   * money may already have moved. A caller must then treat the outcome as
   * unknown, not as a clean refusal it can edit and retry. `.code` is left
   * as classified from the message, so existing callers are unaffected.
   */
  readonly afterTransportFailure: boolean;

  constructor(message: string, options?: {afterTransportFailure?: boolean}) {
    super(classifyRejectionMessage(message), message);
    this.name = 'LedgerRejection';
    this.afterTransportFailure = options?.afterTransportFailure === true;
  }
}

export interface LedgerResponse {
  $umid?: string;
  $summary?: { vote?: number; commit?: number; errors?: string[] };
  $streams?: { new?: { id: string }[]; updated?: { id: string }[] };
  /**
   * What each contract handed back with `returnToRemote`, one entry per
   * contract run. Opaque here; `VarnirClient` reads the new-recipient hold
   * out of it (see withdrawal-hold.ts's `holdFromResponses`).
   */
  $responses?: unknown[];
}

function firstError(response: LedgerResponse): string | null {
  const errors = response.$summary?.errors;
  return errors && errors.length > 0 ? (errors[0] ?? null) : null;
}

const DEFAULT_TIMEOUT_MS = 20_000;

async function fetchWithTimeout(url: string, init: RequestInit, timeoutMs: number): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * A rejection is thrown rather than returned, and is NOT retried against the
 * next node - every node in a Varnir network reaches the same consensus, so a
 * contract-level rejection is the answer, not a transport failure worth
 * retrying. Only an unreachable/timed-out node moves on to the next one in
 * `nodes`. For a send that is the difference between an immediate "you don't
 * have that much" and a long hang before the same message - and it keeps a
 * value transfer from being re-offered to another node after an ambiguous
 * failure, a resubmission the ledger would dedupe by umid but which is
 * better not attempted at all.
 *
 * What counts as a rejection is `$summary.commit`, not the mere presence of
 * `$summary.errors`. One node can report an error while the transaction
 * reaches consensus and commits anyway - a node lagging a revision behind
 * says "Input Stream Position Incorrect" and votes no, and the other three
 * carry it. Treating that as a failure tells the caller nothing happened when
 * money has in fact moved, and the natural response - retry - then does it a
 * second time. Observed against a four-node network, same amount and
 * destination, proposed twice 0.7s apart.
 *
 * The three cases, measured rather than assumed:
 *
 *   clean success      {total:3, vote:3, commit:1}            streams created
 *   genuine rejection  {total:4, vote:0, commit:0, errors:4}  no streams
 *   committed anyway   {total:4, vote:3, commit:1, errors:1}  streams created
 *
 * `commit` counts nodes that committed, and is 1 even on a clean success -
 * the response returns once the origin node has committed rather than waiting
 * for the rest - so "did anything commit" is `commit > 0`, not `commit` equal
 * to `total`.
 *
 * Errors on a committed transaction are left in `$summary.errors` for a
 * caller that wants them; they are a signal about node health, not about
 * whether the transaction happened.
 */
export async function sendToAnyNode(
  nodes: readonly NodeAddress[],
  tx: unknown,
  options?: { timeoutMs?: number },
): Promise<LedgerResponse> {
  const timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  let lastTransportError: unknown;
  let hadTransportFailure = false;
  for (const node of nodes) {
    let body: LedgerResponse;
    try {
      const response = await fetchWithTimeout(
        `${baseUrlOf(node)}/`,
        { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(tx) },
        timeoutMs,
      );
      body = (await response.json()) as LedgerResponse;
    } catch (error) {
      lastTransportError = error;
      hadTransportFailure = true;
      continue;
    }
    const error = firstError(body);
    // Absent `$summary` is treated as not committed: without the counter
    // there is nothing to justify calling a reported error a success.
    if (error && (body.$summary?.commit ?? 0) < 1) {
      throw new LedgerRejection(error, {afterTransportFailure: hadTransportFailure});
    }
    return body;
  }
  throw new VarnirError(
    'NODE_UNREACHABLE',
    `None of the ${nodes.length} chain nodes answered. Last transport error: ${
      lastTransportError instanceof Error ? lastTransportError.message : String(lastTransportError)
    }`,
  );
}
