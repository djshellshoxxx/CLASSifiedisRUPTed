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
  discover_cycles(input_json: string): string;
  match_local_candidates(input_json: string): string;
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
  discoverCycles(input: DiscoverCyclesInput | string): SdkResult<DiscoverCyclesResult>;
  matchLocalCandidates(
    input: MatchLocalCandidatesInput | string,
  ): SdkResult<LocalMatchSuggestion[]>;
}

export function createClassRuptedWasm(raw: RawWasmBindings): Readonly<ClassRuptedWasmSdk>;
export function loadNodeWasm(pkgDir: string): Promise<Readonly<ClassRuptedWasmSdk>>;
