/**
 * One entry node per shared stream.
 *
 * Measured on a 4-node Activeledger network (the stream-contention audit section 4): when
 * several transactions that write the SAME stream enter through DIFFERENT nodes at once, none commits (each node
 * locks the stream for its own entry transaction and votes the others down), and the stream stays locked for about
 * 70 s. Through one node the same load runs in order and all of it commits. So every gateway that writes a shared
 * stream (a market) or touches a tenant (one label per tenant, tenantEntryLabel) sends that transaction through the node chosen from that label, the
 * same node on every gateway.
 *
 * The choice is rendezvous hashing over the POSITIONS of the configured nodes, not their URLs: the gateways name the
 * same node differently (an internal address on one host, a public HTTPS name from another). Every
 * gateway must therefore list the same nodes in the same order (node1, node2, node3, node4). The minigate keeps a
 * copy of these rules in the minigate's entry-node.ts (it cannot import this package); both suites check the same
 * vectors, so the copies cannot drift apart unnoticed.
 */
import {sha256} from '@noble/hashes/sha256';
import {bytesToHex, utf8ToBytes} from '@noble/hashes/utils';
import {LedgerRejection, sendToAnyNode, type LedgerResponse, type NodeAddress} from './send-to-any-node.js';

/**
 * The ONE label every tenant-scoped write is routed by: the tenant id (lower case). A transaction may lock the master,
 * any number of shards and tenant-owned wallets at once (a sweep locks them all), and two writers whose stream sets
 * only overlap cannot be given one node by hashing a stream or a set of streams; hashing the tenant puts every write
 * that touches the tenant on the same node. Copy: the minigate's entry-node.ts (same vectors in both suites).
 */
export function tenantEntryLabel(tenantId: string): string {
  return tenantId.toLowerCase();
}

/**
 * The label a transaction is routed by: the `$stream` under `market` (`$o` before `$i`: markets keep their own label),
 * else the tenant's label when `tenantId` is given. Null for anything else (a user's own transfer): those are sent
 * exactly as before.
 */
export function sharedStreamOf(tx: unknown, tenantId?: string): string | null {
  const body = (tx as {$tx?: unknown})?.$tx ?? tx;
  for (const side of ['$o', '$i'] as const) {
    const id = (body as Record<string, Record<string, {$stream?: unknown}> | undefined>)?.[side]?.market?.$stream;
    if (typeof id === 'string' && id) return id;
  }
  return tenantId ? tenantEntryLabel(tenantId) : null;
}

/**
 * `nodes` in rendezvous order for `streamId`: the first is the stream's entry node, and each next one is where every
 * gateway goes when the ones before it are unreachable. A stable order of positions, so the same stream picks the
 * same position on every gateway, and different streams spread over the nodes.
 */
export function entryNodeOrder<T>(nodes: readonly T[], streamId: string): T[] {
  return nodes
    .map((node, i) => ({node, i, score: bytesToHex(sha256(utf8ToBytes(`${streamId}#${i}`)))}))
    .sort((a, b) => (a.score < b.score ? 1 : a.score > b.score ? -1 : a.i - b.i))
    .map((s) => s.node);
}

/** A refusal because the stream was locked by another transaction ("Busy Locks", status 100, or a peer's IBL01). */
export function isLockRefusal(message: string): boolean {
  return /Busy Locks|IBL01/.test(message);
}

/** The wait before retry `attempt` (1-based) after a lock refusal: doubling from `baseMs`, jittered to 50-100%. */
export function lockRetryDelayMs(attempt: number, baseMs: number, random: () => number): number {
  return Math.round(baseMs * 2 ** (attempt - 1) * (0.5 + random() / 2));
}

export interface StreamSendOptions {
  timeoutMs?: number;
  /** The tenant this sender writes for: every write that names no market is routed by its tenant label. */
  tenantId?: string;
  /** Sends in all, the first included, before a lock refusal is thrown as it is. Default 4. */
  attempts?: number;
  /** Default 250 ms: 125-250, 250-500, 500-1000 ms between the four sends. */
  baseDelayMs?: number;
  random?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/**
 * sendToAnyNode, entering at the node chosen by the transaction's label (sharedStreamOf: its market, else the tenant). Failover is
 * sendToAnyNode's own (only a node that did not answer moves on, here to the next node in the stream's order). A lock
 * refusal is the one rejection retried: the identical signed transaction is sent again after a jittered wait, at most
 * `attempts` times, then the refusal is thrown as it is. Resending is safe: a refused transaction did not commit, and
 * the ledger dedupes a resend of one that did by umid ("Transaction Exists"). A refusal after a transport failure is
 * never retried (the earlier node may have committed it). With no label this is sendToAnyNode, unchanged.
 */
export async function sendToStreamNode(
  nodes: readonly NodeAddress[],
  tx: unknown,
  options: StreamSendOptions = {},
): Promise<LedgerResponse> {
  const stream = sharedStreamOf(tx, options.tenantId);
  const sendOptions = options.timeoutMs === undefined ? undefined : {timeoutMs: options.timeoutMs};
  if (!stream) return sendToAnyNode(nodes, tx, sendOptions);
  const ordered = entryNodeOrder(nodes, stream);
  const attempts = options.attempts ?? 4;
  const random = options.random ?? Math.random;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  for (let attempt = 1; ; attempt++) {
    try {
      return await sendToAnyNode(ordered, tx, sendOptions);
    } catch (e) {
      // On a resend, "Transaction Exists" means an earlier send of these exact bytes is on the ledger: it may have
      // committed after all. Never a clean refusal the caller may edit and send again (it could pay twice), so it is
      // marked an unknown outcome, the flag every caller already reads that way.
      if (attempt > 1 && e instanceof LedgerRejection && /Transaction Exists/.test(e.message)) {
        throw new LedgerRejection(e.message, {afterTransportFailure: true});
      }
      const retry = e instanceof LedgerRejection && !e.afterTransportFailure && isLockRefusal(e.message) && attempt < attempts;
      if (!retry) throw e;
      await sleep(lockRetryDelayMs(attempt, options.baseDelayMs ?? 250, random));
    }
  }
}
