/**
 * ActiveLedger transaction expiry, ms since epoch, set on $tx BEFORE signing so
 * it is inside the signed payload and therefore part of the umid.
 *
 * Two consequences, both wanted, and together the ActiveLedger-native answer to
 * the re-broadcast double-spend:
 *  - a resubmission of the IDENTICAL signed transaction - e.g. send-to-any-node
 *    failing over to the next node after a timeout - carries the SAME umid, so
 *    the ledger dedupes it network-wide instead of running it twice;
 *  - the transaction is only valid until this time, so a captured one cannot be
 *    replayed later.
 * Matches minigate's Chain.getExpire (3 x SEND_TIMEOUTMINS = 3 min); the
 * client's own send-to-any-node timeout+retry budget (a few 20s attempts) sits
 * well inside this window.
 *
 * Activeledger 5.1 hybrid nodes REFUSE to relay a transaction without
 * `$expire`: without it the umid depends on the entry supernode's clock, so a
 * hybrid cannot know it before forwarding, and a resend would get a new umid
 * instead of being caught as a duplicate. Everything Varnir submits carries it
 * (the expiry-enforcement design); this module is
 * the one place the window is defined for code that can import this package.
 */
export const LEDGER_TX_TTL_MS = 3 * 60 * 1000;

/**
 * Stamps `$expire` on a tx body BEFORE it is signed (so it is part of the umid;
 * see the block comment above and core-contract.md section 7). Returns the
 * same body.
 *
 * `fixedExpireAt` is the idempotency handle FOR CLASSICAL secp256k1 KEYS ONLY:
 * with those, signing is deterministic (noble's RFC-6979 nonce), so passing the
 * SAME absolute ms-since-epoch value across a caller-level retry of the same
 * logical transaction reproduces identical signed bytes - and therefore an
 * identical umid - and the ledger dedupes the resubmission (its only
 * double-submit guard is db.exists(umid) on this $expire path) instead of
 * double-sending. Omit it (the default) and each call stamps a fresh expiry.
 *
 * THIS DOES NOT HOLD FOR POST-QUANTUM KEYS. Falcon-512 / ML-DSA-65 signing is
 * non-deterministic (hedged, by FIPS-204 design - do NOT try to make it
 * deterministic), so a re-signed tx carries different `$sigs`, and the umid is
 * a hash of the ENTIRE entry INCLUDING `$sigs` - so a caller-level rebuild+
 * re-sign yields a DIFFERENT umid even with the same `fixedExpireAt`, and the
 * ledger will NOT dedupe it: it double-sends. Idempotency for a post-quantum
 * identity therefore requires resending the SAME already-signed serialized
 * object (which node-failover in sendToAnyNode already does - it re-POSTs the
 * identical bytes, never re-signing), NOT rebuilding the call. A caller that
 * needs retry-safety across process boundaries must persist and resend the
 * signed tx, not re-invoke the method.
 */
export function stampExpiry<T extends {$expire?: number}>(txBody: T, fixedExpireAt?: number): T {
  txBody.$expire = fixedExpireAt ?? Date.now() + LEDGER_TX_TTL_MS;
  return txBody;
}

/**
 * Stamps `$expire` only when the body has none: for a signer handed a body
 * someone else built, which must not move an expiry the builder chose (it may
 * be a deliberate idempotency handle, see stampExpiry).
 */
export function ensureExpiry<T extends {$expire?: number}>(txBody: T): T {
  if (txBody.$expire === undefined) stampExpiry(txBody);
  return txBody;
}

/**
 * For a signer handed a whole `{$tx, $sigs}`: stamps `$expire` only while
 * nobody has signed yet. Adding it after a first signature would change the
 * bytes that signature covers and void it, so a co-signer handed a signed body
 * with no `$expire` is refused instead.
 */
export function stampBeforeFirstSignature(body: {$tx: {$expire?: number}; $sigs?: Record<string, unknown>}): void {
  if (body.$tx.$expire != null) return;
  if (body.$sigs && Object.keys(body.$sigs).length > 0) {
    throw new Error('body has signatures but no $expire: adding one now would void them; the first signer must stamp it');
  }
  stampExpiry(body.$tx);
}

/** The parts of an Activeledger SDK key the default onboard transaction reads. */
interface OnboardableKey {
  name: string;
  type: string;
  key: {pub: {pkcs8pem: string}};
}

/**
 * Activeledger's own default-namespace onboard transaction - the shape
 * sdk-core's TransactionHandler.buildOnboardKeyTx makes - plus `$expire`,
 * unsigned. The SDK's builder signs as it builds, so nothing can be added to
 * its `$tx` afterwards; the raw transports sign this one instead (self-signed
 * under the key's name, as the SDK does).
 */
export function onboardKeyTx(key: OnboardableKey) {
  return {
    $selfsign: true,
    $sigs: {} as Record<string, string>,
    $tx: stampExpiry({
      $contract: 'onboard',
      $i: {[key.name]: {publicKey: key.key.pub.pkcs8pem, type: key.type}} as Record<string, unknown>,
      $namespace: 'default',
    } as {$contract: string; $i: Record<string, unknown>; $namespace: string; $expire?: number}),
  };
}

/** The new identity an onboard created, or the refusal the SDK's onboardKey reports. */
export function onboardedIdentity(name: string, response: any): string {
  const id = response?.$streams?.new?.[0]?.id;
  if (id) return id;
  const errors: string[] = response?.$summary?.errors ?? [];
  throw new Error(
    `Onboarding "${name}" created no identity` +
      (errors.length ? `: ${errors.join('; ')}` : ` - ledger response: ${JSON.stringify(response)}`),
  );
}
