/**
 * Stream reads straight from the public ledger nodes, with no gateway: by default from ONE node (the first in
 * preference order that gives a usable answer), or, opt-in, accepted only when enough nodes agree.
 *
 * The request. Every Activeledger node serves `POST /a/stream` with the body `{"$streams": [id, ...]}` (Endpoints.streams
 * in the Activeledger network package; `GET /a/stream/<id>` is 403). The reply is a JSON array, in no promised order:
 *  - one raw document per id the node holds: the state document (`_id` = the stream id, `_rev`, the contract's
 *    fields) or the `:stream` meta (`_id` = `<id>:stream`, `_rev`, `umid` = the last transaction that wrote the stream,
 *    `name`, `authorities`, `txs`);
 *  - `{"_id": id, "locked": true}` (no `_rev`) for a stream a transaction is writing on that node right now;
 *  - nothing at all for an id the node does not hold (and, if the node's store errors, nothing for any id).
 * Any `:volatile` id makes the whole request 403. The node reads all the ids in one store call (allDocs), so a state
 * document and its `:stream` meta in one request come from the same commit.
 *
 * A node's answer for an id. Each id is read together with its `<id>:stream` meta. A node ANSWERS an id with either
 * its state (the state `_rev`, the meta `umid`, and the state document itself) or "not held" (no state document for
 * the id in an array reply: a valid answer, "not found"). A node gives NO ANSWER for an id when: the request fails
 * (refused connection, DNS, reset), it passes the per-node timeout (headers and body together), the HTTP status is not
 * 2xx (403, 5xx), the body is over MAX_REPLY_BYTES or MAX_REPLY_VALUES, the body is not JSON or not a JSON array, the
 * state document or its meta is `{"locked": true}` with no `_rev`, the state document's `_rev` is not a string, or the
 * state cannot be canonicalised (deeper than MAX_CANONICAL_DEPTH, a number JSON cannot carry, a throwing getter). The
 * first five silence the node for every id in the request; the rest only for that id.
 *
 * Single node (quorum 1, the default). The nodes are asked ONE AT A TIME, in the order given (the client passes its
 * `ledgerNodes` in configured order, the order sendToAnyNode tries them). The first node is asked for every id; each id
 * it answers (state or "not held") is settled by that answer and no other node is asked about it. Only the ids it gave
 * no answer for are asked of the next node, in a new request, and so on down the list. An id no node answers fails.
 *
 * Strict (quorum >= 2, opt-in). Every node is asked at once, each with its own timeout. Two answers agree only when the
 * state `_rev`, the meta `umid` and the canonical state document (keys sorted) are all equal; "not held" agrees with
 * "not held". The read succeeds when the largest group of agreeing nodes has at least `quorum` members and no other
 * group is as large. A node with no answer is never counted for either side.
 *
 * Why one node is enough by default: the reply is unsigned, so one node can serve stale, invented or omitted state. But
 * the ledger re-reads everything a tagged transfer depends on (the tenant master, the shard, the fee, the `tm`
 * membership) when it runs the transaction, and refuses a fee above the signed `maxFee`, so a wrong single-node read
 * costs a refusal, never funds (the node-reads decision).
 */
import type {NodeAddress} from './send-to-any-node.js';

/** Default node-read mode: 1 = read from one node, falling back down the list only when a node gives no answer. */
export const DEFAULT_NODE_READ_QUORUM = 1;
/** Default per-node wait for a `POST /a/stream` answer. */
export const DEFAULT_NODE_READ_TIMEOUT_MS = 10_000;

export interface NodeReadOptions {
  /**
   * 1 (default): single node, first answer in node order wins. A whole number >= 2: strict mode, that many nodes must
   * return the same state. Anything else (0, negative, not a whole number) throws.
   */
  quorum?: number;
  /** Per-node timeout in ms (default 10 000). */
  timeoutMs?: number;
}

/**
 * One id's outcome. `doc` is the state document (the answering node's, or the agreed one in strict mode), or null when
 * the answering node (strict: the quorum) does not hold the stream.
 * `reason` (when not ok) says what the nodes answered, for the caller's error message.
 */
export type NodeReadResult = {ok: true; doc: Record<string, unknown> | null} | {ok: false; reason: string};

/** Deepest nesting canonicalJson accepts. A hostile node can send a document deeper than the stack can recurse. */
export const MAX_CANONICAL_DEPTH = 512;

/**
 * JSON with object keys sorted at every level: the same document gives the same string on every node. Throws for a
 * value nested deeper than MAX_CANONICAL_DEPTH, or holding a number JSON cannot carry (NaN, Infinity: JSON.stringify
 * would turn them into `null` and make two different documents look equal). The node-read path catches the throw and
 * counts the node as giving no answer.
 */
export function canonicalJson(value: unknown): string {
  return canonicalAt(value, 0);
}

function canonicalAt(value: unknown, depth: number): string {
  if (depth > MAX_CANONICAL_DEPTH) throw new Error(`document nested deeper than ${MAX_CANONICAL_DEPTH} levels`);
  if (Array.isArray(value)) return `[${value.map((v) => canonicalAt(v, depth + 1)).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.keys(value as Record<string, unknown>)
      .sort()
      .filter((k) => (value as Record<string, unknown>)[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${canonicalAt((value as Record<string, unknown>)[k], depth + 1)}`);
    return `{${entries.join(',')}}`;
  }
  if (typeof value === 'number' && !Number.isFinite(value)) throw new Error('document holds a number JSON cannot carry');
  return JSON.stringify(value) ?? 'null';
}

/** Largest reply body read from one node. Past it the node gives no answer. */
export const MAX_REPLY_BYTES = 8 * 1024 * 1024;

/**
 * Most JSON values (scalars + containers + object keys) one node's reply may hold. The byte cap does not bound the
 * parsed tree: `[],[],...` is 3 bytes per value and about 30 bytes of tree per value in V8 (8 MB of it is ~240 MB per
 * node, x4 nodes). So values are counted by a cheap token scan BEFORE JSON.parse builds anything.
 */
export const MAX_REPLY_VALUES = 1_000_000;

class ReplyTooBig extends Error {}

/** Throws when `text` holds more than MAX_REPLY_VALUES JSON values. Counts inside every container; builds nothing. */
export function assertValueBudget(text: string): void {
  let count = 0;
  const n = text.length;
  let i = 0;
  const isDelim = (d: number) => d === 0x2c || d === 0x3a || d === 0x5b || d === 0x5d || d === 0x7b || d === 0x7d || d === 0x22 || d <= 0x20;
  while (i < n) {
    const c = text.charCodeAt(i);
    if (c === 0x22) {
      // string (key or value): skip to the closing quote, honouring backslash escapes
      i++;
      while (i < n) {
        const d = text.charCodeAt(i);
        if (d === 0x5c) i += 2;
        else if (d === 0x22) break;
        else i++;
      }
      i++;
      count++;
    } else if (c === 0x5b || c === 0x7b) {
      i++;
      count++;
    } else if (isDelim(c)) {
      i++;
      continue;
    } else {
      // number / true / false / null (or garbage, which JSON.parse rejects later): one value up to the next delimiter
      while (i < n && !isDelim(text.charCodeAt(i))) i++;
      count++;
    }
    if (count > MAX_REPLY_VALUES) throw new ReplyTooBig(`reply holds more than ${MAX_REPLY_VALUES} values`);
  }
}

/** The body as text, never holding more than MAX_REPLY_BYTES of it: reading stops and throws at the cap. */
async function readCappedText(res: Response): Promise<string> {
  const tooBig = () => new ReplyTooBig(`reply is larger than ${MAX_REPLY_BYTES} bytes`);
  const declared = Number(res.headers?.get?.('content-length'));
  if (declared > MAX_REPLY_BYTES) throw tooBig();
  const reader = res.body?.getReader?.();
  if (!reader) {
    const text = await res.text();
    if (text.length > MAX_REPLY_BYTES) throw tooBig();
    return text;
  }
  const decoder = new TextDecoder();
  let total = 0;
  let text = '';
  for (;;) {
    const {done, value} = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_REPLY_BYTES) {
      void reader.cancel().catch(() => undefined);
      throw tooBig();
    }
    text += decoder.decode(value, {stream: true});
  }
  return text + decoder.decode();
}

function baseUrlOf(node: NodeAddress): string {
  return typeof node === 'string' ? node : `${node.protocol}://${node.host}:${node.port}`;
}

/**
 * One node's reply array, or a short reason it gave none (timeout, HTTP status, unreadable body). The timeout is the
 * node's TOTAL deadline: it covers the headers and the whole body. It aborts the request and also settles the wait
 * itself, so a body that is slow, endless or served by something that ignores the abort cannot hold the read past it.
 * Exported for tag-free-switch.ts, which reads a contract's `:data` document (not a bare stream id) the same way.
 */
export async function askNode(node: NodeAddress, body: string, timeoutMs: number): Promise<unknown[] | string> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<string>((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve(`timed out after ${timeoutMs} ms`);
    }, timeoutMs);
  });
  const ask = (async (): Promise<unknown[] | string> => {
    try {
      const res = await fetch(`${baseUrlOf(node).replace(/\/+$/, '')}/a/stream`, {
        method: 'POST',
        headers: {'Content-Type': 'application/json', Accept: 'application/json'},
        body,
        signal: controller.signal,
      });
      if (!res.ok) return `HTTP ${res.status}`;
      const text = await readCappedText(res);
      assertValueBudget(text);
      const parsed: unknown = JSON.parse(text);
      return Array.isArray(parsed) ? parsed : 'not an array';
    } catch (e) {
      if (controller.signal.aborted) return `timed out after ${timeoutMs} ms`;
      const m = (e as Error)?.message ?? 'error';
      return e instanceof ReplyTooBig ? m : `unreachable (${m})`;
    }
  })();
  try {
    return await Promise.race([ask, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

type Answer = {node: number; key: string; label: string; doc: Record<string, unknown> | null} | {node: number; none: string};

/** What one node's reply says about one id. */
function answerFor(node: number, reply: unknown[] | string, id: string): Answer {
  if (typeof reply === 'string') return {node, none: reply};
  // A hostile reply (too deep to canonicalise, a number JSON cannot carry, a throwing getter) must only silence this
  // node for this id, never throw out of the read.
  try {
    return answerForUnsafe(node, reply, id);
  } catch {
    return {node, none: 'unreadable reply'};
  }
}

function answerForUnsafe(node: number, reply: unknown[], id: string): Answer {
  const docs = reply.filter((d): d is Record<string, unknown> => !!d && typeof d === 'object');
  const state = docs.find((d) => d._id === id);
  const meta = docs.find((d) => d._id === `${id}:stream`);
  if ((state && state.locked === true && state._rev === undefined) || (meta && meta.locked === true && meta._rev === undefined)) {
    return {node, none: 'locked'};
  }
  if (!state) return {node, key: 'absent', label: 'not found', doc: null};
  if (typeof state._rev !== 'string') return {node, none: 'no _rev'};
  const umid = typeof meta?.umid === 'string' ? meta.umid : null;
  return {node, key: canonicalJson([state._rev, umid, state]), label: `_rev ${state._rev} umid ${umid ?? 'none'}`, doc: state};
}

/**
 * Reads `ids` (bare stream ids, no `:` suffix) from `nodes` (in preference order) and returns, per id, the answer of the
 * first node that gives one (quorum 1, the default) or the state at least `quorum` nodes agree on (quorum >= 2); see
 * the file comment for both rules. Never throws for a node failure: a read no node answers (strict: that reaches no
 * quorum) comes back `{ok: false, reason}`. Throws only for a bad id or a bad quorum.
 */
export async function readStreamsFromNodes(
  nodes: readonly NodeAddress[],
  ids: readonly string[],
  options: NodeReadOptions = {},
): Promise<Map<string, NodeReadResult>> {
  const quorum = options.quorum ?? DEFAULT_NODE_READ_QUORUM;
  if (!Number.isInteger(quorum) || quorum < 1) {
    throw new Error(`nodeReadQuorum must be a whole number of at least 1 (1 = one node, 2 or more = that many nodes must agree); got ${String(quorum)}.`);
  }
  for (const id of ids) {
    if (typeof id !== 'string' || id === '' || id.includes(':')) {
      throw new Error(`A node read takes bare stream ids (no ':' suffix); got '${String(id)}'.`);
    }
  }
  const timeoutMs = options.timeoutMs ?? DEFAULT_NODE_READ_TIMEOUT_MS;
  const bodyFor = (want: readonly string[]) => JSON.stringify({$streams: want.flatMap((id) => [id, `${id}:stream`])});
  const results = new Map<string, NodeReadResult>();

  if (quorum === 1) {
    const seen = new Map<string, string[]>(ids.map((id) => [id, []]));
    let pending = [...ids];
    for (let i = 0; i < nodes.length && pending.length > 0; i++) {
      const reply = await askNode(nodes[i]!, bodyFor(pending), timeoutMs);
      for (const id of pending) {
        const a = answerFor(i, reply, id);
        if ('key' in a) results.set(id, {ok: true, doc: a.doc});
        else seen.get(id)!.push(`node ${i + 1}: ${a.none}`);
      }
      pending = pending.filter((id) => !results.has(id));
    }
    for (const id of pending) {
      results.set(id, {ok: false, reason: `none of the ${nodes.length} ledger nodes gave a usable answer (${seen.get(id)!.join('; ')})`});
    }
    return results;
  }

  const body = bodyFor(ids);
  const replies = await Promise.all(nodes.map((node) => askNode(node, body, timeoutMs)));
  for (const id of ids) {
    const answers = replies.map((reply, i) => answerFor(i, reply, id));
    const groups = new Map<string, Array<Extract<Answer, {key: string}>>>();
    for (const a of answers) {
      if ('key' in a) groups.set(a.key, [...(groups.get(a.key) ?? []), a]);
    }
    const sorted = [...groups.values()].sort((a, b) => b.length - a.length);
    const best = sorted[0];
    if (best && best.length >= quorum && (sorted[1]?.length ?? 0) < best.length) {
      results.set(id, {ok: true, doc: best[0]!.doc});
      continue;
    }
    const seen = answers.map((a) => `node ${a.node + 1}: ${'key' in a ? a.label : a.none}`).join('; ');
    results.set(id, {
      ok: false,
      reason: `${quorum} of ${nodes.length} ledger nodes must return the same state, and they did not (${seen})`,
    });
  }
  return results;
}
