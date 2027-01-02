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
 * base-URL strings while scanner-web and the phone wallet hold targets built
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
   * money may already have moved. Also true, with no transport failure, for
   * the entry node's answers that do not say whether it committed
   * (UNDECIDED below), for no commits with no errors, and for a reply with no
   * `$summary`. A caller must then treat the outcome as
   * unknown, not as a clean refusal it can edit and retry. `.code` is left
   * as classified from the message, so existing callers are unaffected.
   */
  readonly afterTransportFailure: boolean;
  /** The transaction to look up, when an undecided answer names it (the new umid when the node resent it under one). */
  readonly umid?: string;
  /** Every error the node gave, in its order. `message` is one of them. */
  readonly errors: readonly string[];

  constructor(message: string, options?: {afterTransportFailure?: boolean; umid?: string; errors?: readonly string[]}) {
    super(classifyRejectionMessage(message), message);
    this.name = 'LedgerRejection';
    this.afterTransportFailure = options?.afterTransportFailure === true;
    if (options?.umid) this.umid = options.umid;
    this.errors = options?.errors ?? [message];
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

/**
 * The entry node's own answers that do not decide the transaction (the same as minigate's undecidedEntryAnswer):
 * - "Result not confirmed, check <umid> before sending this transaction again" (the release after 5.21.0): the node could
 *   not tell in time whether the network committed it. The last error, after the ones the node had;
 * - "Transaction Expired : <$expire>": from Activeledger 5.21.0 also after an attempt that may have committed (never a
 *   contract's "... has expired");
 * - "Transaction Exists : <umid>": these exact bytes were accepted before, so they may well have committed;
 * - "Could not check whether <umid> was already accepted, try again shortly": the node could not tell.
 */
const UNDECIDED = /^(Result not confirmed\b|Transaction (Expired|Exists)\b|Could not check whether [0-9a-f]{64} was already accepted\b)/;
const NOT_CONFIRMED = /^Result not confirmed\b/;

/** The umid an undecided answer names: the one the node resent the transaction under when it says so. */
function umidNamed(error: string): string | undefined {
  return (/\(resent as ([0-9a-f]{64})\)$/.exec(error) ?? /[0-9a-f]{64}/.exec(error))?.slice(-1)[0];
}

/**
 * The rejection for a node's answer in which nothing committed. Every error is read: an undecided one is the message
 * wherever it is in the list, so `.code` is never that of the refusal beside it (a caller would act on that). The one
 * exception is onboarding's "Stream Name Exists": that name is taken whatever became of this transaction, and onboard
 * answers with the key's own id.
 */
function rejectionOf(body: LedgerResponse | null, status: number, hadTransportFailure: boolean): LedgerRejection {
  const errors = (Array.isArray(body?.$summary?.errors) ? body.$summary.errors : []).map((e) => String(e ?? ''));
  const undecided = errors.find((e) => NOT_CONFIRMED.test(e)) ?? errors.find((e) => UNDECIDED.test(e));
  if (undecided !== undefined) {
    const message = errors.find((e) => /Stream Name Exists/i.test(e)) ?? undecided;
    return new LedgerRejection(message, {afterTransportFailure: true, umid: umidNamed(undecided), errors});
  }
  if (errors.length) return new LedgerRejection(errors[0]!, {afterTransportFailure: hadTransportFailure, errors});
  if (body?.$summary) {
    return new LedgerRejection('the ledger answered no commits and no errors: the outcome is unknown', {afterTransportFailure: true});
  }
  const said = JSON.stringify((body as {error?: unknown} | null)?.error ?? body).slice(0, 200);
  return new LedgerRejection(`the node answered HTTP ${status} without a result (${said}): the outcome is unknown`, {afterTransportFailure: true});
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
 * Some uncommitted answers do not say the transaction failed: UNDECIDED above
 * (anywhere in `errors`), no commits with no errors, and a reply with no
 * `$summary` at all (an HTTP 500 `{error}`). They are thrown as a LedgerRejection
 * flagged `afterTransportFailure`, the flag callers read as an unknown outcome.
 *
 * When no node answers, the VarnirError is NODE_UNREACHABLE with `retryable`
 * false: a node may have committed the transaction and lost the reply.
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
    let body: LedgerResponse | null;
    let status: number;
    try {
      const response = await fetchWithTimeout(
        `${baseUrlOf(node)}/`,
        { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(tx) },
        timeoutMs,
      );
      status = response.status;
      body = (await response.json()) as LedgerResponse | null;
    } catch (error) {
      lastTransportError = error;
      hadTransportFailure = true;
      continue;
    }
    // An absent counter is treated as not committed: nothing else says the transaction happened.
    if (body && (body.$summary?.commit ?? 0) >= 1) return body;
    throw rejectionOf(body, status, hadTransportFailure);
  }
  throw new VarnirError(
    'NODE_UNREACHABLE',
    `None of the ${nodes.length} chain nodes answered. Last transport error: ${
      lastTransportError instanceof Error ? lastTransportError.message : String(lastTransportError)
    }`,
    // Any of them may have committed it and lost the reply.
    {retryable: !hadTransportFailure},
  );
}
