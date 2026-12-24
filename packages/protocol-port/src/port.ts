// ProtocolPort: stable, implementation-neutral, ALL-ASYNC boundary between the app and the ClassRupted
// protocol implementation (today: legacy TS in packages/{federation,security}; tomorrow: Rust SDK via WASM).
// Rules: protocol failures are VALUES (PortResult), never thrown. A rejected promise = adapter defect.
// No imports from implementation packages here: this file is the contract an SDK adapter implements.
import type { PortErrorCode } from './errors.ts';

export interface PortError {
  readonly code: PortErrorCode;
  /** Human/debug text. Never compared across implementations. Never contains key material. */
  readonly message: string;
  /** Implementation-specific original error (legacy AppError, WASM error). Debug only; shape not stable. */
  readonly cause?: unknown;
}

export type PortResult<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: PortError };

export function portOk<T>(value: T): PortResult<T> {
  return { ok: true, value };
}

export function portErr<T = never>(code: PortErrorCode, message: string, cause?: unknown): PortResult<T> {
  return cause === undefined ? { ok: false, error: { code, message } } : { ok: false, error: { code, message, cause } };
}

export interface PortInfo {
  /** Adapter id, e.g. 'legacy-ts', 'rust-sdk-wasm'. */
  readonly implementation: string;
  /** Wire envelope major (`v`) this implementation speaks. */
  readonly protocolVersion: number;
  /** Rust SDK semver, or null when the implementation is NOT the SDK (legacy adapter). */
  readonly sdkVersion: string | null;
}

/** Unsigned envelope (CTR-FED-001 FED-7). `v` is typed number so callers can express (and see rejected) v != 1. */
export interface EnvelopeDraft {
  readonly v: number;
  readonly type: string;
  readonly author: string;
  readonly createdAt: string;
  readonly seq: number;
  readonly prev: string | null;
  readonly payload: unknown;
  /** `ext.signerKey` (did:key) selects the signing device key; `ext.crit` lists critical extensions. */
  readonly ext?: Readonly<Record<string, unknown>>;
}

export interface SignedEnvelope extends EnvelopeDraft {
  readonly v: 1;
  readonly cid: string;
  readonly sig: string;
}

/**
 * Result of a SUCCESSFUL verifyEnvelope. (Named PortVerifiedEnvelope: `VerifiedEnvelope` is already the branded alpha
 * envelope of @classrup/federation, a different shape.)
 *
 * SECURITY: `ok` proves only "the key named by `signerKey` signed exactly these bytes". It does NOT prove `author` wrote
 * them: `author` is a CLAIM taken from the wire. Any key can sign an envelope with `author` = a victim did and
 * `ext.signerKey` = the attacker's own did; verification still succeeds.
 * Treat `author` as an authenticated identity ONLY when `signerIsAuthor` is true, or after you verified a delegation
 * from `signerKey` (device key, CTR-FED-001 FED-7) to `author` (principal) yourself. The port resolves no delegations.
 *
 * CONTENT: `envelope` is the parsed, verified content, a deep copy owned by this result, deep-frozen. USE IT. Never re-parse
 * the wire text you passed in: the verifier accepts several texts for one signature (BOM-prefixed bytes, `1.0` for `1`,
 * escapes, integers beyond 2^53) and only this object is what the signature and cid cover. It may carry unknown top-level
 * members when cid and signature cover them. Results of the port are plain data; this one (and the sign result) is
 * deep-frozen, a rule conformance pins, so callers may rely on it.
 */
export interface PortVerifiedEnvelope {
  readonly cid: string;
  /** CLAIMED principal (wire `author`). Unauthenticated unless `signerIsAuthor` or you verified the delegation. */
  readonly author: string;
  /** ext.signerKey when present, else author. This is the key whose Ed25519 signature was actually verified. */
  readonly signerKey: string;
  /** `signerKey === author`: the author's own key signed it, so `author` is authenticated by the signature alone. */
  readonly signerIsAuthor: boolean;
  /** The verified content (the parsed wire envelope incl. cid and sig), deep-copied and deep-frozen. */
  readonly envelope: SignedEnvelope;
}

export interface VerifyOptions {
  /** Extension names the caller understands; any other name in ext.crit is rejected (PORT_EXT_REJECTED). */
  readonly understoodExt?: readonly string[];
}

export interface ProtocolPort {
  info(): Promise<PortInfo>;
  /**
   * RFC 8785 JCS bytes of ONE snapshot of `value` (own property descriptors read once; accessors and `get` traps never run).
   * A value outside the JSON domain (undefined, NaN, lone surrogate, cycles, Date, accessors...) => PORT_CANONICALIZATION_FAILED;
   * nesting deeper than 32 => PORT_LIMIT_EXCEEDED.
   */
  canonicalize(value: unknown): Promise<PortResult<Uint8Array>>;
  /** unpadded base64url SHA-256 (43 chars). */
  sha256Base64url(bytes: Uint8Array): Promise<PortResult<string>>;
  /**
   * cid = 'sha256-' + base64url(SHA-256(JCS(envelope minus sig and cid))). Input may carry cid/sig; they are ignored (even
   * non-JSON values there). A whole argument that is not a plain object => PORT_INVALID_INPUT; an own top-level `__proto__`
   * member => PORT_ENVELOPE_INVALID (verify refuses it too, so cidOf and verify can never disagree); a value outside the
   * JSON domain => PORT_CANONICALIZATION_FAILED; size/depth => PORT_LIMIT_EXCEEDED.
   */
  cidOf(envelope: EnvelopeDraft | Readonly<Record<string, unknown>>): Promise<PortResult<string>>;
  didKeyEncode(publicKey: Uint8Array): Promise<PortResult<string>>;
  didKeyDecode(did: string): Promise<PortResult<Uint8Array>>;
  /**
   * Ed25519 over JCS(envelope minus sig). secretKey = 32-byte seed. Deterministic. The draft is read as ONE snapshot; the
   * result is a deep-frozen copy that shares no objects with `draft`.
   * Never mutates or freezes `draft`, `secretKey`, or anything reachable from them.
   * Verdicts: a draft that is not a plain object (or a bad key) => PORT_INVALID_INPUT. Only the draft members
   * v,type,author,createdAt,seq,prev,payload,ext exist: any OTHER own top-level member (also a symbol key or `__proto__`)
   * => PORT_ENVELOPE_INVALID (never silently dropped from the signed bytes), and so is a missing or `undefined` required
   * member or a wrong-typed/out-of-range one (author, type, createdAt, seq, prev). A non-JSON-domain value anywhere in the
   * draft (NaN, Date, accessor, cycle...) => PORT_CANONICALIZATION_FAILED; size/depth => PORT_LIMIT_EXCEEDED; `v` != 1 =>
   * PORT_UNSUPPORTED_VERSION; a bad did => PORT_DID_UNSUPPORTED. An ext rule violation in the draft is a CALLER bug:
   * PORT_INVALID_INPUT. NOT checked: that `secretKey` belongs to `author`/`ext.signerKey`. A mismatching key signs fine and
   * the envelope can never verify (PORT_SIGNATURE_INVALID); the port has no `publicKeyOf`.
   */
  signEnvelope(draft: EnvelopeDraft, secretKey: Uint8Array): Promise<PortResult<SignedEnvelope>>;
  /**
   * Verify a wire envelope (strict JSON text or its UTF-8 bytes). Check order is part of the contract:
   * strict parse/limits -> ext rules -> reserved member (own top-level `__proto__`) -> version -> structure ->
   * author/signerKey did -> sig format -> cid -> signature.
   * Wire verdicts: unparseable text/bytes => PORT_NOT_CANONICAL; size/depth => PORT_LIMIT_EXCEEDED; JSON that is not a
   * well-formed envelope (not an object, missing/ill-typed member, reserved member) => PORT_ENVELOPE_INVALID.
   * Wire-side ext violations are verdicts about hostile input: PORT_EXT_REJECTED (never PORT_INVALID_INPUT).
   * SECURITY: ok does NOT authenticate `author`; read `PortVerifiedEnvelope.signerIsAuthor` (see that type), and use
   * `PortVerifiedEnvelope.envelope`, never your own re-parse of `raw`.
   * Unknown top-level members are accepted when cid and signature cover them (JCS covers the whole envelope).
   * Legacy asymmetry, pinned not hidden: an envelope with NO `payload` member verifies, while signEnvelope refuses to
   * produce one (CTR-FED-001 does not say payload is required).
   */
  verifyEnvelope(raw: string | Uint8Array, opts?: VerifyOptions): Promise<PortResult<PortVerifiedEnvelope>>;
}

/* ---------------------------------------------------------------- extensions: relay batches and chain rules */
// Additive to ProtocolPort, which stays as it was. Both shipped adapters implement them (see ExtendedProtocolPort).

/** PortErrorCode plus the two verdicts only the extension operations can give. */
export type ExtensionErrorCode =
  | PortErrorCode
  /** This adapter (or the bindings it was given) has no implementation of the operation. */
  | 'PORT_UNSUPPORTED'
  /** A gap-buffer cap refused the envelope (retryable). */
  | 'PORT_BUFFER_FULL';

export interface ExtensionError {
  readonly code: ExtensionErrorCode;
  readonly message: string;
  readonly cause?: unknown;
}

export type ExtensionResult<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: ExtensionError };

export interface RelayBatchInput {
  /** The receiving relay's canonical inbox URI, exactly as configured there. */
  readonly targetUri: string;
  /** Name under which the receiver pinned the public key of `secretKey`. */
  readonly keyid: string;
  /** 1..128 characters. Also the request nonce: use a fresh one for every new batch. */
  readonly batchId: string;
  /** 1..100 signed envelopes, in delivery order. Signatures are NOT checked here; the receiver verifies them. */
  readonly envelopes: readonly (SignedEnvelope | Readonly<Record<string, unknown>>)[];
  /** Clock, in milliseconds since the Unix epoch. */
  readonly nowMs: number;
  /** Optional signature lifetime, 1..300 seconds. */
  readonly expiresInSec?: number;
}

/** A ready-to-send request (RFC 9421 relay profile). Send `headers` and `body` unchanged. */
export interface SignedRelayBatch {
  readonly method: 'POST';
  readonly targetUri: string;
  readonly headers: {
    readonly 'Signature-Input': string;
    readonly Signature: string;
    readonly 'Content-Digest': string;
  };
  readonly body: Uint8Array;
}

export interface RelayBatchPort {
  /** `secretKey` = the relay's 32-byte request-signing seed; used for this call only, never stored or logged. */
  buildRelayBatch(input: RelayBatchInput, secretKey: Uint8Array): Promise<ExtensionResult<SignedRelayBatch>>;
}

export interface ChainHeadRef {
  readonly seq: number;
  readonly cid: string;
}

/** Chain metadata of an envelope that ALREADY verified. The caller vouches for it. */
export interface ChainLinkRow {
  readonly cid: string;
  readonly author: string;
  readonly signerKey: string;
  readonly stream: string;
  readonly seq: number;
  readonly prev: string | null;
}

export interface BufferedChainRow extends ChainLinkRow {
  readonly id: string;
  readonly source: string;
  readonly isFreshAuthor: boolean;
  readonly receivedAtMs: number;
  readonly bufferedUntilMs: number;
  readonly heldOnFork?: boolean;
}

export interface ChainViewInput {
  readonly head?: ChainHeadRef | null;
  readonly knownCids?: readonly string[];
  readonly neighbours?: readonly { readonly cid: string; readonly seq: number; readonly prev: string | null }[];
  readonly openForks?: { readonly cids: readonly string[]; readonly conflictSeqs?: readonly number[] };
  readonly authorAnchoredAtMs?: number;
  readonly authorAcceptedCount?: number;
  readonly bufferedEntries?: readonly BufferedChainRow[];
}

export interface ChainDecideInput {
  readonly view: ChainViewInput;
  readonly source: string;
  readonly nowMs: number;
}

export type ChainDecision =
  | { readonly kind: 'duplicate'; readonly cid: string }
  | { readonly kind: 'held_on_fork'; readonly cid: string; readonly prev: string | null; readonly seq: number }
  | {
      readonly kind: 'fork';
      readonly reason: 'seq_collision' | 'prev_mismatch';
      readonly conflictSeq: number;
      readonly existingCid: string;
      readonly incomingCid: string;
      readonly expectedPrev?: string | null;
      readonly actualPrev?: string | null;
    }
  | { readonly kind: 'anchor' | 'next'; readonly cid: string; readonly seq: number; readonly head: ChainHeadRef }
  | { readonly kind: 'backfill'; readonly cid: string; readonly seq: number; readonly prev: string | null; readonly neighboursChecked: readonly number[] }
  | { readonly kind: 'reanchor'; readonly reason: 'FEDERATION_GAP_TOO_LARGE'; readonly cid: string; readonly seq: number; readonly missing: readonly [number, number] }
  | {
      readonly kind: 'buffer';
      readonly cid: string;
      readonly seq: number;
      readonly missing: readonly [number, number];
      readonly until: string;
      readonly bufferedUntilMs: number;
      readonly evictIds: readonly string[];
    };

export interface ChainForkRow {
  readonly reason: 'seq_collision' | 'prev_mismatch';
  readonly seq: number;
  readonly cid: string;
  readonly existingCid?: string;
  readonly expectedPrev?: string | null;
  readonly actualPrev?: string | null;
}

export interface ChainDrainInput {
  readonly head: ChainHeadRef;
  readonly bufferedEntries: readonly BufferedChainRow[];
}

export interface ChainDrainOutcome {
  readonly accepted: readonly string[];
  readonly skippedDuplicates: readonly string[];
  readonly forks: readonly ChainForkRow[];
  readonly remaining: readonly string[];
  readonly head: ChainHeadRef;
}

export interface ChainExpiredInput {
  readonly bufferedEntries: readonly BufferedChainRow[];
  readonly nowMs: number;
  readonly headSeq?: number;
  readonly headSeqByChain?: Readonly<Record<string, number>>;
  readonly lastObservedNowMs?: number;
  readonly heldOnForkIds?: readonly string[];
}

export interface ChainExpiredOutcome {
  readonly released: readonly { readonly id: string; readonly chainGap: true }[];
  readonly remaining: readonly string[];
  readonly fetch: readonly (readonly [number, number])[];
  readonly fetchByChain: readonly {
    readonly chain: { readonly author: string; readonly signerKey: string; readonly stream: string };
    readonly headSeq: number;
    readonly missing: readonly (readonly [number, number])[];
  }[];
  readonly nextObservedNowMs: number;
}

export interface ChainVerifyInput {
  readonly links: readonly ChainLinkRow[];
}

export interface ChainVerifyOutcome {
  readonly segments: readonly { readonly startSeq: number; readonly endSeq: number; readonly headCid: string; readonly length: number }[];
  readonly gaps: readonly (readonly [number, number])[];
  readonly forks: readonly ChainForkRow[];
}

export interface TombstoneEffectInput {
  readonly type: string;
  readonly author: string;
  readonly signerKey: string;
  /** The caller checked that `signerKey` is delegated by `author`. */
  readonly signerAuthorized?: boolean;
  readonly signerIsRelay?: boolean;
  readonly targetAuthor?: string | null;
  /**
   * Tombstones already held for unseen targets, by this issuer and by the whole tenant. Both are required when the
   * target is unseen (`targetAuthor` absent), so the cap (mod_records V17: 50 and 1000) cannot be skipped.
   */
  readonly issuerPending?: number;
  readonly tenantPending?: number;
  readonly receiver: 'issuing_relay' | 'peer_relay' | 'vault';
}

export interface TombstoneEffectOutcome {
  readonly effect: 'delete' | 'pending_target' | 'remove_from_index' | 'advisory' | 'refused_unauthorized' | 'refused_invalid' | 'refused_pending_limit';
}

export interface RecordTimeInput {
  readonly createdAtMs: number;
  readonly nowMs: number;
  readonly maxAgeMs?: number;
  readonly ownImport?: boolean;
}

export interface RecordTimeOutcome {
  readonly valid: boolean;
  readonly reason?: string;
}

export interface RecordVersionRow {
  readonly registryVersion?: number;
  readonly author: string;
  readonly signerKey: string;
  readonly stream: string;
  readonly seq: number;
}

export interface RecordSupersedesInput {
  readonly newer: RecordVersionRow;
  readonly older: RecordVersionRow;
}

/**
 * Chain and record rules (CR-PROTO-0003 CRP-ENV-070..073): pure decisions over caller-owned state with injected time.
 * Nothing is stored. None of them establishes that `signerKey` may sign for `author`.
 */
export interface ChainPort {
  /** Verifies the wire envelope, then places it in its chain. */
  chainDecide(raw: string, input: ChainDecideInput): Promise<ExtensionResult<ChainDecision>>;
  chainDrain(input: ChainDrainInput): Promise<ExtensionResult<ChainDrainOutcome>>;
  chainExpired(input: ChainExpiredInput): Promise<ExtensionResult<ChainExpiredOutcome>>;
  chainVerify(input: ChainVerifyInput): Promise<ExtensionResult<ChainVerifyOutcome>>;
  tombstoneEffect(input: TombstoneEffectInput): Promise<ExtensionResult<TombstoneEffectOutcome>>;
  checkRecordTime(input: RecordTimeInput): Promise<ExtensionResult<RecordTimeOutcome>>;
  recordSupersedes(input: RecordSupersedesInput): Promise<ExtensionResult<{ readonly supersedes: boolean }>>;
}

export type ExtendedProtocolPort = ProtocolPort & RelayBatchPort & ChainPort;
