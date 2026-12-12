/**
 * Whether tag-free tenancy fees (`tenantFeeFromIdentity` on Varnir.CryptoTransfer) are on, read from the public ledger
 * nodes, for the clients that must show and cap a member's ledger-transfer fee only once the ledger charges it
 * (the tag-free switch runbook, CLIENTS).
 *
 * The switch is contract data: each node serves `<CryptoTransfer id>:data` to `POST /a/stream` (`{_id, _rev, data}`,
 * the switch at `data.tenantFeeFromIdentity`), the document the contract's own vote reads (tenantFeeFromIdentityOn:
 * on only when `enabled` is exactly true). Contract data is node-local and the ledger decides by majority, so this
 * answers ON only when MORE THAN HALF of the configured nodes each serve a document with `enabled === true`. Anything
 * else is OFF: a node that does not answer, times out, answers too much (node-read.ts askNode caps), serves no such
 * document, or reads off; no nodes configured; a contract id that is not 64 hex. A node listed twice (the same URL) is
 * asked and counted once. Off is the safe answer: the client then
 * signs a member's transfer with no cap, as it did before the switch-on, and the ledger's own 3% limit applies.
 *
 * Never throws. Answers are cached per (contract id, node list) for TAG_FREE_SWITCH_CACHE_MS, in memory only, so a
 * wallet that builds a fresh client per read does not ask the nodes on every review. A read no node answered is OFF,
 * cached for TAG_FREE_SWITCH_FAILED_CACHE_MS only, so unreachable nodes do not add the timeout to every send.
 * `fresh: true` skips the cached answer and asks the nodes now (a signer's last check before signing, so a switch that
 * moved while a review stood open is seen); it still fails closed to OFF and still stores what it read.
 */
import {askNode} from './node-read.js';
import type {NodeAddress} from './send-to-any-node.js';

/** How long an answer (ON or OFF) is reused before the nodes are asked again. */
export const TAG_FREE_SWITCH_CACHE_MS = 2 * 60_000;
/** How long a read that no node answered (OFF) is reused: short, so a recovered node set is read again soon. */
export const TAG_FREE_SWITCH_FAILED_CACHE_MS = 30_000;
/** Per-node wait for the switch read; the nodes are asked at once, so this bounds the whole read. */
export const TAG_FREE_SWITCH_TIMEOUT_MS = 5_000;

const cache = new Map<string, {on: boolean; until: number}>();

/** Forgets every cached answer (tests, or a caller that must read afresh). */
export function clearTagFreeSwitchCache(): void {
  cache.clear();
}

function nodeKey(node: NodeAddress): string {
  return typeof node === 'string' ? node : `${node.protocol}://${node.host}:${node.port}`;
}

/** One node's reply: whether it serves the `:data` document with the switch exactly on. */
function readsOn(reply: unknown[] | string, dataId: string): boolean {
  if (typeof reply === 'string') return false;
  try {
    const doc = reply.find((d) => !!d && typeof d === 'object' && (d as {_id?: unknown})._id === dataId) as {data?: any} | undefined;
    const sw = doc && doc.data && typeof doc.data === 'object' ? doc.data.tenantFeeFromIdentity : null;
    return !!sw && typeof sw === 'object' && sw.enabled === true;
  } catch {
    return false;
  }
}

/**
 * True only when more than half of `nodes` serve `<cryptoTransferId>:data` with `tenantFeeFromIdentity.enabled === true`
 * (see the file comment). Cached; never throws; fails closed (false).
 */
export async function readTagFreeFeesOnFromNodes(
  nodes: readonly NodeAddress[],
  cryptoTransferId: string,
  options: {timeoutMs?: number; now?: () => number; fresh?: boolean} = {},
): Promise<boolean> {
  try {
    // One vote per node: the same URL listed twice is asked once and counted once.
    const unique = [...new Map(nodes.map((node) => [nodeKey(node), node] as const)).values()];
    if (typeof cryptoTransferId !== 'string' || !/^[0-9a-f]{64}$/.test(cryptoTransferId) || unique.length === 0) return false;
    const now = options.now ?? Date.now;
    const key = `${cryptoTransferId}|${unique.map(nodeKey).join(',')}`;
    const hit = cache.get(key);
    if (hit && now() < hit.until && options.fresh !== true) return hit.on;
    const dataId = `${cryptoTransferId}:data`;
    const body = JSON.stringify({$streams: [dataId]});
    const timeoutMs = options.timeoutMs ?? TAG_FREE_SWITCH_TIMEOUT_MS;
    const replies = await Promise.all(unique.map((node) => askNode(node, body, timeoutMs).catch((): string => 'error')));
    // No node answered at all: OFF, remembered only briefly (TAG_FREE_SWITCH_FAILED_CACHE_MS).
    if (replies.every((r) => typeof r === 'string')) {
      cache.set(key, {on: false, until: now() + TAG_FREE_SWITCH_FAILED_CACHE_MS});
      return false;
    }
    const onVotes = replies.filter((r) => readsOn(r, dataId)).length;
    const on = onVotes * 2 > unique.length;
    cache.set(key, {on, until: now() + TAG_FREE_SWITCH_CACHE_MS});
    return on;
  } catch {
    return false;
  }
}
