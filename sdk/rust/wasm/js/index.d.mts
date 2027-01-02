/**
 * TypeScript declarations for the portable `classrupted-wasm` JS/ESM wrapper.
 */

export interface FieldIssue {
  path: string;
  code: string;
}

export interface SdkError {
  code: string;
  reason: string | null;
  message: string;
  step?: string;
  outcome?: string;
  fields?: FieldIssue[];
}

export type SdkResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: SdkError };

export interface SdkInfo {
  protocolVersion: number;
  sdkVersion: string;
  implementation: string;
  features: string[];
  unicodeVersion: string;
}

export interface CanonicalJsonResult {
  canonical: string;
}

export interface ParseStrictJsonOptions {
  maxBytes?: number;
  maxDepth?: number;
  maxRawBytes?: number;
  rejectFloats?: boolean;
  bom?: 'reject' | 'strip';
}

export interface DecodedBytes {
  bytes: Uint8Array;
  length: number;
  hex: string;
}

export interface DidResult {
  did: string;
}

export interface DecodedDidKey {
  publicKey: Uint8Array;
  publicKeyHex: string;
  publicKeyBase64url: string;
}

export interface DerivedPublicKey extends DecodedDidKey {
  did: string;
}

export interface SignatureResult {
  signature: Uint8Array;
  signatureHex: string;
  signatureBase64url: string;
}

export interface ValidResult {
  valid: boolean;
}

export interface CidResult {
  cid: string;
}

export type EnvelopeProfile = 'portable' | 'compat';

export interface EnvelopeDraftInput {
  type: string;
  author: string;
  createdAt: string;
  seq: number;
  prev?: string | null;
  payload: unknown;
  ext?: Record<string, unknown>;
}

export interface SignEnvelopeOptions {
  profile?: EnvelopeProfile;
  signerKey?: string;
  strictDidKeys?: boolean;
}

export interface SignedEnvelopeResult {
  canonical: string;
  cid: string;
  sig: string;
}

export interface VerifyEnvelopeOptions {
  nowMs?: number;
  profile?: EnvelopeProfile;
  understoodExt?: string[];
  maxSkewMs?: number;
  strictDidKeys?: boolean;
  /**
   * Opt-in KD-56 / OD-34 top-level `__proto__` rejection right after VS03 (before VS04 `v`).
   * Defaults to `false` to preserve `classrupted-core` default behavior while OD-34 is open.
   */
  rejectReservedProto?: boolean;
}

export interface VerifiedEnvelopeResult {
  cid: string;
  author: string;
  signerKey: string;
  payload: 'present' | 'absent';
  createdAtMs: number;
  createdAtStatus: 'not_checked' | 'within_skew' | 'skewed' | 'unknown';
  skewDeltaMs: number | null;
  notChecked: string[];
  /** Canonical RFC 8785 JSON of the verified envelope (use instead of re-parsing raw wire text). */
  canonical: string;
}

export interface ContentDigestResult {
  header: string;
}

export interface SignRequestInput {
  method: string;
  targetUri: string;
  headers?: Array<[string, string]>;
  body?: number[];
  bodyUtf8?: string;
  bodyBase64url?: string;
  keyid: string;
  nonce: string;
  nowMs: number;
  profile?: 'device' | 'relay';
  expiresInSec?: number;
}

export interface SignedRequestHeaders {
  signatureInput: string;
  signature: string;
  contentDigest: string;
}

export interface RelayBatchInput {
  targetUri: string;
  keyid: string;
  /** Also the request nonce; 1..128 UTF-16 code units. */
  batchId: string;
  nowMs: number;
  expiresInSec?: number;
  /** Wire JSON text of each signed envelope (1..100). */
  envelopes: string[];
}
export interface SignedRelayBatchResult extends SignedRequestHeaders {
  /** Canonical JSON body; send it unchanged. */
  body: string;
}
export interface MatchEdgeInput {
  giverId: string;
  receiverId: string;
  inventoryItemId: string;
  listingCid: string;
  wantCid: string;
  receiverOfferingListingCid?: string;
  valueMinor: string;
  currency: string;
  distanceBucket: number;
  wantCreatedAt: number;
}

export interface CycleClockDescriptor {
  kind: 'zero' | 'tick' | 'list' | 'nan' | 'infinity';
  step?: number;
  values?: number[];
}

export interface DiscoverCyclesInput {
  now: number;
  edges: MatchEdgeInput[];
  options?: {
    localPrincipal?: string;
    lmax?: number;
    expansionBudget?: number;
    timeBudgetMs?: number;
    maxSuggestions?: number;
  };
  clock?: CycleClockDescriptor;
}

export interface CycleScore {
  participants: number;
  imbalancePermille: number;
  maxDistanceBucket: number;
  oldestWantAgeDays: number;
}

export interface CycleSuggestion {
  cycleKey: string;
  legs: MatchEdgeInput[];
  score: CycleScore;
}

export interface MatchStats {
  nodes: number;
  edges: number;
  expansions: number;
  durationMs: number | null;
  cyclesFound: number;
  truncated: 'none' | 'expansions' | 'time' | 'results';
}

export interface DiscoverCyclesResult {
  suggestions: CycleSuggestion[];
  inputHash: string;
  stats: MatchStats;
}

export interface MatchLocalCandidatesInput {
  criteria: Record<string, unknown>;
  candidates: unknown[];
  options: {
    ownerId: string;
    now: number;
    blockedOwners?: string[];
  };
  cancelled?: boolean;
}

export interface LocalMatchSuggestion {
  ownerId: string;
  listingId: string;
  revision: number;
  cid: string;
}

export interface ChainHead {
  seq: number;
  cid: string;
}

/** Chain metadata of an envelope that already verified. */
export interface ChainLink {
  cid: string;
  author: string;
  /** The did:key that signed: `ext.signerKey`, else `author`. */
  signerKey: string;
  stream: string;
  seq: number;
  prev: string | null;
}

export interface BufferedEnvelopeEntry extends ChainLink {
  id: string;
  source: string;
  isFreshAuthor: boolean;
  receivedAtMs: number;
  bufferedUntilMs: number;
  heldOnFork?: boolean;
}

export interface ChainDecideInput {
  view: {
    head?: ChainHead | null;
    knownCids?: string[];
    neighbours?: Array<{ cid: string; seq: number; prev: string | null }>;
    openForks?: { cids: string[]; conflictSeqs?: number[] };
    authorAnchoredAtMs?: number;
    authorAcceptedCount?: number;
    bufferedEntries?: BufferedEnvelopeEntry[];
  };
  source: string;
  nowMs: number;
}

export type ChainDecision =
  | { kind: 'duplicate'; cid: string }
  | { kind: 'held_on_fork'; cid: string; prev: string | null; seq: number }
  | {
      kind: 'fork';
      reason: 'seq_collision' | 'prev_mismatch';
      conflictSeq: number;
      existingCid: string;
      incomingCid: string;
      expectedPrev?: string | null;
      actualPrev?: string | null;
    }
  | { kind: 'anchor' | 'next'; cid: string; seq: number; head: ChainHead }
  | {
      kind: 'backfill';
      cid: string;
      seq: number;
      prev: string | null;
      neighboursChecked: number[];
    }
  | {
      kind: 'reanchor';
      reason: 'FEDERATION_GAP_TOO_LARGE';
      cid: string;
      seq: number;
      missing: [number, number];
    }
  | {
      kind: 'buffer';
      cid: string;
      seq: number;
      missing: [number, number];
      until: string | null;
      bufferedUntilMs: number;
      evictIds: string[];
    };

export interface ChainForkNotice {
  reason: 'seq_collision' | 'prev_mismatch';
  seq: number;
  cid: string;
  existingCid?: string;
  expectedPrev?: string | null;
  actualPrev?: string | null;
}

export interface ChainDrainResult {
  accepted: string[];
  skippedDuplicates: string[];
  forks: ChainForkNotice[];
  remaining: string[];
  head: ChainHead;
}

export interface ChainExpiredInput {
  bufferedEntries: BufferedEnvelopeEntry[];
  nowMs: number;
  headSeq?: number;
  headSeqByChain?: Record<string, number>;
  lastObservedNowMs?: number;
  heldOnForkIds?: string[];
}

export interface ChainExpiredResult {
  released: Array<{ id: string; chainGap: true }>;
  remaining: string[];
  fetch: Array<[number, number]>;
  fetchByChain: Array<{
    chain: { author: string; signerKey: string; stream: string };
    headSeq: number;
    missing: Array<[number, number]>;
  }>;
  nextObservedNowMs: number;
}

export interface ChainVerifyResult {
  segments: Array<{ startSeq: number; endSeq: number; headCid: string; length: number }>;
  gaps: Array<[number, number]>;
  forks: ChainForkNotice[];
}

export interface TombstoneInput {
  type: string;
  author: string;
  signerKey: string;
  /** The caller checked the delegation of `signerKey` for `author`. */
  signerAuthorized?: boolean;
  signerIsRelay?: boolean;
  targetAuthor?: string | null;
  /** Tombstones already held for unseen targets. Required, with `tenantPending`, when the target is unseen. */
  issuerPending?: number;
  tenantPending?: number;
  receiver: 'issuing_relay' | 'peer_relay' | 'vault';
}

export type TombstoneResult =
  | { effect: 'delete' | 'pending_target' | 'remove_from_index' | 'advisory' }
  | { error: 'FEDERATION_TOMBSTONE_UNAUTHORIZED' | 'VALIDATION_FAILED' | 'RATE_LIMITED' };

export interface RecordTimeInput {
  createdAtMs: number;
  nowMs: number;
  maxAgeMs?: number;
  ownImport?: boolean;
}

export interface RecordVersionInput {
  registryVersion?: number;
  author: string;
  signerKey: string;
  stream: string;
  seq: number;
}

export interface BuildSignatureBaseInput {
  method: string;
  targetUri: string;
  headers?: Array<[string, string]>;
  covered: string[];
  paramsTail: string;
}

export interface SignatureBaseResult {
  base: string;
}

export interface VerifyRequestKeyEntry {
  publicKeyHex: string;
  kind: 'device' | 'peer_relay';
}

export interface SeenNonceEntry {
  keyid: string;
  nonce: string;
  expiresAtMs: number;
}

export interface VerifyRequestInput {
  method: string;
  targetUri: string;
  headers?: Array<[string, string]>;
  body?: number[];
  bodyUtf8?: string;
  bodyBase64url?: string;
  nowMs: number;
  profile?: 'device' | 'relay';
  keys: Record<string, VerifyRequestKeyEntry>;
  resolverThrows?: string[];
  seenNonces?: SeenNonceEntry[];
}

export interface VerifiedRequestResult {
  keyid: string;
  kind: 'device' | 'peer_relay';
  tag?: string;
  nonce?: string;
  expiresAtMs?: number;
}

export interface CycleLegsInput {
  legs: MatchEdgeInput[];
}

export interface CanonicalRingResult {
  ring: MatchEdgeInput[];
}

export interface CycleKeyResult {
  key: string;
}

export interface RankRelevanceInput {
  candidates: Record<string, unknown>[];
  config?: Record<string, unknown> | null;
  context: Record<string, unknown>;
}

export interface RerankFairnessInput {
  candidates: Record<string, unknown>[];
  pageParams: Record<string, unknown>;
  options: Record<string, unknown>;
}

export interface AuditFairnessPageInput {
  items: unknown;
  options?: Record<string, unknown> | null;
}

export interface RawWasmBindings {
  sdk_info(): string;
  canonicalize_json(raw_utf8: Uint8Array): string;
  parse_strict_json(raw_utf8: Uint8Array, options_json: string): string;
  sha256_base64url(bytes: Uint8Array): string;
  base64url_encode(bytes: Uint8Array): string;
  base64url_decode(text: string, max_bytes: number): string;
  did_key_encode(public_key: Uint8Array): string;
  did_key_decode(did: string): string;
  did_key_decode_strict(did: string): string;
  ed25519_public_key(seed: Uint8Array): string;
  ed25519_sign(seed: Uint8Array, message: Uint8Array): string;
  ed25519_verify_strict(public_key: Uint8Array, message: Uint8Array, signature: Uint8Array): string;
  cid_of_envelope(envelope_json: string): string;
  sign_envelope(draft_json: string, seed: Uint8Array, options_json: string): string;
  verify_envelope_bytes(raw_bytes: Uint8Array, options_json: string): string;
  verify_envelope_text(raw_text: string, options_json: string): string;
  compute_content_digest(body: Uint8Array): string;
  verify_content_digest(header: string, body: Uint8Array): string;
  sign_request(input_json: string, seed: Uint8Array): string;
  build_relay_batch(input_json: string, seed: Uint8Array): string;
  discover_cycles(input_json: string): string;
  match_local_candidates(input_json: string): string;
  chain_decide(envelope_text: string, input_json: string, options_json: string): string;
  chain_drain(input_json: string): string;
  chain_expired(input_json: string): string;
  chain_verify(input_json: string): string;
  tombstone_effect(input_json: string): string;
  check_record_time(input_json: string): string;
  record_supersedes(input_json: string): string;
  build_signature_base(input_json: string): string;
  verify_request(input_json: string): string;
  canonical_ring(input_json: string): string;
  cycle_key(input_json: string): string;
  rank_relevance(input_json: string): string;
  rerank_fairness(input_json: string): string;
  rerank_fairness_windowed(input_json: string): string;
  audit_fairness_page(input_json: string): string;
}

export interface ClassRuptedWasmSdk {
  sdkInfo(): SdkResult<SdkInfo>;
  canonicalizeJson(rawUtf8: Uint8Array | string): SdkResult<CanonicalJsonResult>;
  parseStrictJson(
    rawUtf8: Uint8Array | string,
    options?: ParseStrictJsonOptions | string,
  ): SdkResult<CanonicalJsonResult>;
  sha256Base64url(bytes: Uint8Array | string): SdkResult<string>;
  base64urlEncode(bytes: Uint8Array | string): SdkResult<string>;
  base64urlDecode(text: string, maxBytes: number): SdkResult<DecodedBytes>;
  didKeyEncode(publicKey: Uint8Array): SdkResult<DidResult>;
  didKeyDecode(did: string): SdkResult<DecodedDidKey>;
  didKeyDecodeStrict(did: string): SdkResult<DecodedDidKey>;
  ed25519PublicKey(seed: Uint8Array): SdkResult<DerivedPublicKey>;
  ed25519Sign(seed: Uint8Array, message: Uint8Array | string): SdkResult<SignatureResult>;
  ed25519VerifyStrict(
    publicKey: Uint8Array,
    message: Uint8Array | string,
    signature: Uint8Array,
  ): SdkResult<ValidResult>;
  cidOfEnvelope(envelope: Record<string, unknown> | string): SdkResult<CidResult>;
  signEnvelope(
    draft: EnvelopeDraftInput | string,
    seed: Uint8Array,
    options?: SignEnvelopeOptions | string,
  ): SdkResult<SignedEnvelopeResult>;
  verifyEnvelopeBytes(
    rawBytes: Uint8Array,
    options?: VerifyEnvelopeOptions | string,
  ): SdkResult<VerifiedEnvelopeResult>;
  verifyEnvelopeText(
    rawText: string,
    options?: VerifyEnvelopeOptions | string,
  ): SdkResult<VerifiedEnvelopeResult>;
  computeContentDigest(body: Uint8Array | string): SdkResult<ContentDigestResult>;
  verifyContentDigest(header: string, body: Uint8Array | string): SdkResult<ValidResult>;
  signRequest(
    input: SignRequestInput | string,
    seed: Uint8Array,
  ): SdkResult<SignedRequestHeaders>;
  buildRelayBatch(
    input: RelayBatchInput | string,
    seed: Uint8Array,
  ): SdkResult<SignedRelayBatchResult>;
  discoverCycles(input: DiscoverCyclesInput | string): SdkResult<DiscoverCyclesResult>;
  matchLocalCandidates(
    input: MatchLocalCandidatesInput | string,
  ): SdkResult<LocalMatchSuggestion[]>;
  /** Verifies the envelope, then places it in its chain. */
  chainDecide(
    envelopeText: string,
    input: ChainDecideInput | string,
    options?: VerifyEnvelopeOptions | string,
  ): SdkResult<ChainDecision>;
  chainDrain(input: {
    head: ChainHead;
    bufferedEntries: BufferedEnvelopeEntry[];
  }): SdkResult<ChainDrainResult>;
  chainExpired(input: ChainExpiredInput): SdkResult<ChainExpiredResult>;
  chainVerify(input: { links: ChainLink[] }): SdkResult<ChainVerifyResult>;
  tombstoneEffect(input: TombstoneInput): SdkResult<TombstoneResult>;
  checkRecordTime(
    input: RecordTimeInput,
  ): SdkResult<{ valid: boolean; reason?: 'in_future' | 'too_old' }>;
  recordSupersedes(input: {
    newer: RecordVersionInput;
    older: RecordVersionInput;
  }): SdkResult<{ supersedes: boolean }>;
  buildSignatureBase(input: BuildSignatureBaseInput | string): SdkResult<SignatureBaseResult>;
  verifyRequest(input: VerifyRequestInput | string): SdkResult<VerifiedRequestResult>;
  canonicalRing(input: CycleLegsInput | string): SdkResult<CanonicalRingResult>;
  cycleKey(input: CycleLegsInput | string): SdkResult<CycleKeyResult>;
  rankRelevance(input: RankRelevanceInput | string): SdkResult<Record<string, unknown>[]>;
  rerankFairness(input: RerankFairnessInput | string): SdkResult<Record<string, unknown>>;
  rerankFairnessWindowed(input: RerankFairnessInput | string): SdkResult<Record<string, unknown>>;
  auditFairnessPage(input: AuditFairnessPageInput | string): SdkResult<Record<string, unknown>>;
}

export function createClassRuptedWasm(raw: RawWasmBindings): Readonly<ClassRuptedWasmSdk>;
export function loadNodeWasm(pkgDir?: string): Promise<Readonly<ClassRuptedWasmSdk>>;
