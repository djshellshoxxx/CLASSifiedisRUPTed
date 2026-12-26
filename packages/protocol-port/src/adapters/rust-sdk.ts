// Portable ProtocolPort adapter over the Rust SDK WASM bindings (`classrupted-wasm`).
//
// Isomorphic (zero `node:*` imports): callers inject any initialized `RustSdkWasmBindings`
// (for example `createClassRuptedWasm(raw)` or `await loadNodeWasm(pkgDir)` from
// `sdk/rust/wasm/js/index.mjs` targeting `nodejs`, `web`, `bundler`, or `deno`).
//
// Rules:
// - Protocol failures are returned as `PortResult` values; promises never reject.
// - Unmapped SDK errors, malformed binding envelopes, or thrown exceptions fail closed as `PORT_INTERNAL`.
// - Caller inputs are snapshotted in one pass (`snapshot.ts`), never mutated, never frozen in place.
// - Returned byte buffers are freshly allocated and returned objects are deep-frozen.
// - No protocol primitives are implemented locally; all protocol operations delegate to `bindings`.
import type { PortErrorCode } from '../errors.ts';
import {
  portErr,
  portOk,
  type ChainDecideInput,
  type EnvelopeDraft,
  type ExtendedProtocolPort,
  type ExtensionErrorCode,
  type ExtensionResult,
  type PortInfo,
  type PortResult,
  type PortVerifiedEnvelope,
  type ProtocolPort,
  type RelayBatchInput,
  type SignedEnvelope,
  type SignedRelayBatch,
  type TombstoneEffectOutcome,
  type VerifyOptions,
} from '../port.ts';
import {
  SnapshotError,
  extensionErr,
  guardExtension,
  snapshotChainInput,
  snapshotRecord,
  snapshotRelayBatch,
  snapshotValue,
  type ChainOperation,
} from './snapshot.ts';

const MAX_ENVELOPE_BYTES = 262_144;
const MAX_ENVELOPE_DEPTH = 32;
const MAX_RAW_WIRE_BYTES = MAX_ENVELOPE_BYTES * 4;

const DRAFT_KEYS = ['v', 'type', 'author', 'createdAt', 'seq', 'prev', 'payload', 'ext'] as const;
const DRAFT_KEY_SET: ReadonlySet<string> = new Set(DRAFT_KEYS);
const REQUIRED_DRAFT_KEYS = ['v', 'type', 'author', 'createdAt', 'seq', 'prev', 'payload'] as const;
const RESERVED_KEYS: ReadonlySet<string> = new Set(['__proto__']);
const CID_AND_SIG: ReadonlySet<string> = new Set(['cid', 'sig']);

const textEncoder = new TextEncoder();

export interface RustSdkFieldIssue {
  readonly path: string;
  readonly code: string;
}

export interface RustSdkError {
  readonly code: string;
  readonly reason: string | null;
  readonly message: string;
  readonly step?: string;
  readonly outcome?: string;
  readonly fields?: readonly RustSdkFieldIssue[];
}

export type RustSdkResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: RustSdkError };

export interface RustSdkInfoValue {
  readonly protocolVersion: number;
  readonly sdkVersion: string;
  readonly implementation: string;
  readonly features: readonly string[];
  readonly unicodeVersion?: string;
}

export interface RustSdkCanonicalJsonValue {
  readonly canonical: string;
}

export interface RustSdkDidValue {
  readonly did: string;
}

export interface RustSdkDecodedDidKeyValue {
  readonly publicKey: Uint8Array;
  readonly publicKeyHex: string;
  readonly publicKeyBase64url: string;
}

export interface RustSdkCidValue {
  readonly cid: string;
}

export interface RustSdkSignedEnvelopeValue {
  readonly canonical: string;
  readonly cid: string;
  readonly sig: string;
}

export interface RustSdkVerifiedEnvelopeValue {
  readonly cid: string;
  readonly author: string;
  readonly signerKey: string;
  readonly payload: 'present' | 'absent';
  readonly createdAtMs: number;
  readonly createdAtStatus: 'not_checked' | 'within_skew' | 'skewed' | 'unknown';
  readonly skewDeltaMs: number | null;
  readonly notChecked: readonly string[];
  readonly canonical: string;
}

export type RustSdkEnvelopeProfile = 'compat' | 'portable';

export interface RustSdkSignOptions {
  readonly profile?: RustSdkEnvelopeProfile;
  readonly signerKey?: string;
  readonly strictDidKeys?: boolean;
}

export interface RustSdkVerifyOptions {
  readonly nowMs?: number;
  readonly profile?: RustSdkEnvelopeProfile;
  readonly understoodExt?: readonly string[];
  readonly maxSkewMs?: number;
  readonly strictDidKeys?: boolean;
  readonly rejectReservedProto?: boolean;
}

/**
 * Minimal portable binding contract required by `createRustSdkPort`.
 * Satisfied directly by `ClassRuptedWasmSdk` from `sdk/rust/wasm/js/index.mjs` across all
 * `wasm-bindgen` targets (`nodejs`, `web`, `bundler`, `deno`).
 */
export interface RustSdkWasmBindings {
  sdkInfo(): RustSdkResult<RustSdkInfoValue>;
  canonicalizeJson(rawUtf8: Uint8Array | string): RustSdkResult<RustSdkCanonicalJsonValue>;
  sha256Base64url(bytes: Uint8Array | string): RustSdkResult<string>;
  didKeyEncode(publicKey: Uint8Array): RustSdkResult<RustSdkDidValue>;
  didKeyDecode(did: string): RustSdkResult<RustSdkDecodedDidKeyValue>;
  didKeyDecodeStrict(did: string): RustSdkResult<RustSdkDecodedDidKeyValue>;
  cidOfEnvelope(envelope: Record<string, unknown> | string): RustSdkResult<RustSdkCidValue>;
  signEnvelope(
    draft: Record<string, unknown> | string,
    seed: Uint8Array,
    options?: RustSdkSignOptions | string,
  ): RustSdkResult<RustSdkSignedEnvelopeValue>;
  verifyEnvelopeBytes(
    rawBytes: Uint8Array,
    options?: RustSdkVerifyOptions | string,
  ): RustSdkResult<RustSdkVerifiedEnvelopeValue>;
  verifyEnvelopeText(
    rawText: string,
    options?: RustSdkVerifyOptions | string,
  ): RustSdkResult<RustSdkVerifiedEnvelopeValue>;
  // Optional: a binding without them still works; the matching port operation answers PORT_UNSUPPORTED.
  buildRelayBatch?(input: string, seed: Uint8Array): RustSdkResult<unknown>;
  chainDecide?(envelopeText: string, input: string, options?: RustSdkVerifyOptions): RustSdkResult<unknown>;
  chainDrain?(input: string): RustSdkResult<unknown>;
  chainExpired?(input: string): RustSdkResult<unknown>;
  chainVerify?(input: string): RustSdkResult<unknown>;
  tombstoneEffect?(input: string): RustSdkResult<unknown>;
  checkRecordTime?(input: string): RustSdkResult<unknown>;
  recordSupersedes?(input: string): RustSdkResult<unknown>;
}

export interface RustSdkPortOptions {
  /**
   * Envelope policy profile forwarded to `classrupted-wasm`.
   * Defaults to `'compat'` for `ProtocolPort` parity (including cross-key signing and `legacy-ts`
   * differential equivalence). Set `'portable'` for spec-strict signing and BOM-byte rejection.
   */
  readonly profile?: RustSdkEnvelopeProfile;
  /**
   * Opt-in strict Ed25519 curve-point validation on `didKeyDecode`, `signEnvelope`, and
   * `verifyEnvelope` (`IR-010` / `OD-29`). Defaults to `false` so `ProtocolPort` small-order
   * forgery vectors reach Ed25519 verification (`PORT_SIGNATURE_INVALID`) as pinned by conformance.
   */
  readonly strictDidKeys?: boolean;
}

export interface RustSdkErrorMapping {
  readonly sdkCode: string;
  readonly reason?: string;
  readonly context: 'verify' | 'sign' | 'cid' | 'canonicalize' | 'didKeyEncode' | 'didKeyDecode' | 'any';
  readonly port: PortErrorCode;
  readonly note: string;
}

/**
 * Explicit mapping table from Rust SDK / `classrupted-wasm` errors to `PortErrorCode`.
 * Unknown or unmapped codes fail closed to `PORT_INTERNAL` (never silently a protocol verdict).
 */
export const SDK_ERROR_MAP: readonly RustSdkErrorMapping[] = Object.freeze([
  Object.freeze({
    sdkCode: 'FED_SIGNATURE_INVALID',
    reason: 'invalid_length|invalid_public_key_length',
    context: 'didKeyEncode',
    port: 'PORT_DID_UNSUPPORTED',
    note: 'didKeyEncode with a non-32-byte Uint8Array maps to PORT_DID_UNSUPPORTED per ProtocolPort contract.',
  }),
  Object.freeze({
    sdkCode: 'FED_SIGNATURE_INVALID',
    context: 'any',
    port: 'PORT_SIGNATURE_INVALID',
    note: 'Malformed signature encoding/length (VS08) or strict Ed25519 verification failure (VS12).',
  }),
  Object.freeze({
    sdkCode: 'FEDERATION_CID_MISMATCH',
    context: 'any',
    port: 'PORT_CID_MISMATCH',
    note: 'Claimed cid malformed (VS09) or recomputed cid differs (VS10).',
  }),
  Object.freeze({
    sdkCode: 'FEDERATION_DID_UNSUPPORTED',
    context: 'any',
    port: 'PORT_DID_UNSUPPORTED',
    note: 'Unsupported or malformed Ed25519 did:key (VS06/VS07, sign, or didKeyDecode).',
  }),
  Object.freeze({
    sdkCode: 'UNSUPPORTED_SCHEMA_VERSION',
    context: 'any',
    port: 'PORT_UNSUPPORTED_VERSION',
    note: 'Envelope version v != 1 (VS04 or sign draft).',
  }),
  Object.freeze({
    sdkCode: 'VALIDATION_FAILED',
    context: 'verify',
    port: 'PORT_EXT_REJECTED',
    note: 'Wire-side ext rule violation at VS03 (fields present). Options/binding bugs fail closed to PORT_INTERNAL.',
  }),
  Object.freeze({
    sdkCode: 'VALIDATION_FAILED',
    reason: 'invalid_ext',
    context: 'sign',
    port: 'PORT_INVALID_INPUT',
    note: 'Caller-side ext rule violation in a draft being signed.',
  }),
  Object.freeze({
    sdkCode: 'VALIDATION_FAILED',
    reason: 'missing_type|missing_author|missing_created_at|invalid_seq|missing_payload|invalid_prev|unknown_draft_field|invalid_draft',
    context: 'sign',
    port: 'PORT_ENVELOPE_INVALID',
    note: 'Missing, ill-typed, or out-of-range envelope draft member.',
  }),
  Object.freeze({
    sdkCode: 'FEDERATION_ENVELOPE_NOT_CANONICALIZABLE',
    reason: 'raw_too_large|depth_exceeded|canonical_too_large|[size]',
    context: 'any',
    port: 'PORT_LIMIT_EXCEEDED',
    note: 'Envelope exceeds raw cap, canonical 262144 B cap (including +95 B sig overhead), or depth 32.',
  }),
  Object.freeze({
    sdkCode: 'FEDERATION_ENVELOPE_NOT_CANONICALIZABLE',
    reason: 'invalid_utf8|bom|byte_order_mark|unexpected_eof|unexpected_token|unterminated_string|control_char|invalid_escape|lone_surrogate|number_grammar|number_non_finite|duplicate_key|trailing_content',
    context: 'verify',
    port: 'PORT_NOT_CANONICAL',
    note: 'Wire input failed strict UTF-8 / RFC 8259 / duplicate-key parsing (VS01).',
  }),
  Object.freeze({
    sdkCode: 'FEDERATION_ENVELOPE_NOT_CANONICALIZABLE',
    reason: 'not_an_object|reserved_member|null(VS04/VS05/sign-shape)',
    context: 'any',
    port: 'PORT_ENVELOPE_INVALID',
    note: 'Valid JSON that is not a well-formed envelope object, reserved top-level __proto__, or invalid member shape.',
  }),
  Object.freeze({
    sdkCode: 'CODEC_REJECTED',
    reason: 'depth_exceeded|canonical_too_large|raw_input_too_large',
    context: 'any',
    port: 'PORT_LIMIT_EXCEEDED',
    note: 'Codec depth or size limit exceeded during canonicalize, cidOf, or signEnvelope.',
  }),
  Object.freeze({
    sdkCode: 'CODEC_REJECTED',
    reason: 'lone_surrogate|non_finite_number|float_not_allowed',
    context: 'any',
    port: 'PORT_CANONICALIZATION_FAILED',
    note: 'In-memory value outside RFC 8785 JSON domain during canonicalize, cidOf, or signEnvelope (e.g. lone surrogate).',
  }),
  Object.freeze({
    sdkCode: 'INTERNAL',
    context: 'any',
    port: 'PORT_INTERNAL',
    note: 'Adapter or WASM runtime internal failure; never a protocol verdict.',
  }),
]);

export const RUST_SDK_ADAPTER_CONTRACT = Object.freeze({
  id: 'rust-sdk-wasm',
  protocolVersion: 1,
  sdkPackage: 'classrupted-wasm',
  notSdkCompliance: false,
  preservesAlphaWire: true,
} as const);

export interface RustSdkDeclaredDivergence {
  readonly decisionId: string;
  readonly summary: string;
  readonly rustSdkDefault: string;
  readonly protocolPortAdapter: string;
  readonly affectedVectors?: readonly string[];
}

/**
 * Honest declaration of unresolved owner decisions (`OWNER-DECISIONS.md`) that affect
 * behavior between default `classrupted-core` / `classrupted-wasm`, `ProtocolPort`, and the PWA.
 */
export const RUST_SDK_DECLARED_DIVERGENCES: readonly RustSdkDeclaredDivergence[] = Object.freeze([
  Object.freeze({
    decisionId: 'OD-34',
    summary: 'Top-level "__proto__" member reservation (KD-56 / IR-014).',
    rustSdkDefault:
      'classrupted-core and default classrupted-wasm (rejectReservedProto: false) treat top-level "__proto__" as an ordinary JSON member: 6 appended vectors fail at VS10 with FEDERATION_CID_MISMATCH and 3 signed vectors verify ok.',
    protocolPortAdapter:
      'createRustSdkPort opts into rejectReservedProto: true on verifyEnvelope and rejects own top-level "__proto__" on cidOf/signEnvelope to maintain 0-diff parity with ProtocolPort and legacy-ts (PORT_ENVELOPE_INVALID).',
    affectedVectors: Object.freeze([
      'proto-top-level-appended-number',
      'proto-top-level-appended-null',
      'proto-top-level-appended-string',
      'proto-top-level-appended-true',
      'proto-top-level-appended-array',
      'proto-top-level-appended-object',
      'proto-top-level-signed-number',
      'proto-top-level-signed-string',
      'proto-top-level-signed-object',
    ]),
  }),
  Object.freeze({
    decisionId: 'OD-29',
    summary: 'Default envelope profile (Compat vs Portable) and strict_did_keys default.',
    rustSdkDefault:
      'classrupted-core defaults to Profile::Compat and strict_did_keys(false); classrupted-wasm defaults to profile="portable" and strictDidKeys=false.',
    protocolPortAdapter:
      'createRustSdkPort defaults to profile="compat" and strictDidKeys=false so ProtocolPort cross-key signing and small-order key forgery pins (PORT_SIGNATURE_INVALID) match legacy-ts; callers may opt into profile="portable" and strictDidKeys=true.',
  }),
  Object.freeze({
    decisionId: 'OD-02',
    summary: 'Alpha hex-CID wire format vs canonical base64url-CID ProtocolPort wire.',
    rustSdkDefault:
      'Rust SDK implements canonical sha256-<base64url> envelopes (CR-PROTO-0003) only.',
    protocolPortAdapter:
      'ProtocolPort covers canonical sha256-<base64url> envelopes only; live PWA alpha sha256-<hex> envelopes (apps/pwa/src/protocol.ts) remain separate and untouched until OD-02 cutover.',
  }),
  Object.freeze({
    decisionId: 'OD-30',
    summary: 'Unicode NFC normalization version in classrupted-matching (nfc feature).',
    rustSdkDefault:
      'classrupted-matching uses unicode-normalization 0.1.26 (Unicode 18.0; 34 combining-class deltas vs Unicode 17.0 / Node 22).',
    protocolPortAdapter:
      'Outside ProtocolPort envelope surface; tracked here for full SDK transparency pending OD-30.',
  }),
  Object.freeze({
    decisionId: 'OD-31',
    summary: 'RFC 9421 sign_request signer-side strictness (Signature-Input <= 4096, HTTP method token).',
    rustSdkDefault:
      'classrupted-core sign_request stays aligned with the TS oracle pending OD-31.',
    protocolPortAdapter:
      'Outside ProtocolPort envelope surface; tracked here for full SDK transparency pending OD-31.',
  }),
]);

const REQUIRED_BINDING_METHODS: readonly (keyof RustSdkWasmBindings)[] = Object.freeze([
  'sdkInfo',
  'canonicalizeJson',
  'sha256Base64url',
  'didKeyEncode',
  'didKeyDecode',
  'didKeyDecodeStrict',
  'cidOfEnvelope',
  'signEnvelope',
  'verifyEnvelopeBytes',
  'verifyEnvelopeText',
]);

const LIMIT_REASONS: ReadonlySet<string> = new Set([
  'raw_too_large',
  'raw_input_too_large',
  'depth_exceeded',
  'canonical_too_large',
]);

const WIRE_SYNTAX_REASONS: ReadonlySet<string> = new Set([
  'invalid_utf8',
  'bom',
  'byte_order_mark',
  'unexpected_eof',
  'unexpected_token',
  'unterminated_string',
  'control_char',
  'invalid_escape',
  'lone_surrogate',
  'number_grammar',
  'number_non_finite',
  'duplicate_key',
  'trailing_content',
]);

const DRAFT_STRUCTURE_REASONS: ReadonlySet<string> = new Set([
  'missing_type',
  'missing_author',
  'missing_created_at',
  'invalid_seq',
  'missing_payload',
  'invalid_prev',
  'unknown_draft_field',
  'invalid_draft',
]);

const VALUE_DOMAIN_REASONS: ReadonlySet<string> = new Set([
  'lone_surrogate',
  'non_finite_number',
  'number_non_finite',
  'float_not_allowed',
]);

const isBytes = (x: unknown): x is Uint8Array => x instanceof Uint8Array;

function isResultEnvelope(x: unknown): x is RustSdkResult<unknown> {
  if (x === null || typeof x !== 'object') return false;
  const rec = x as Record<string, unknown>;
  if (rec['ok'] === true) return 'value' in rec;
  if (rec['ok'] === false) {
    const err = rec['error'];
    return err !== null && typeof err === 'object' && typeof (err as Record<string, unknown>)['code'] === 'string';
  }
  return false;
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    for (const k of Reflect.ownKeys(value)) {
      const desc = Object.getOwnPropertyDescriptor(value, k);
      if (desc !== undefined && 'value' in desc) deepFreeze(desc.value);
    }
    Object.freeze(value);
  }
  return value;
}

function hasNonFiniteNumber(value: unknown): boolean {
  if (typeof value === 'number') return !Number.isFinite(value);
  if (value === null || typeof value !== 'object') return false;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      if (hasNonFiniteNumber(value[i])) return true;
    }
    return false;
  }
  for (const k of Reflect.ownKeys(value)) {
    const desc = Object.getOwnPropertyDescriptor(value, k);
    if (desc !== undefined && 'value' in desc && hasNonFiniteNumber(desc.value)) return true;
  }
  return false;
}

function hasLoneSurrogate(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const cu = text.charCodeAt(i);
    if (cu >= 0xd800 && cu <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        i++;
      } else {
        return true;
      }
    } else if (cu >= 0xdc00 && cu <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function describeSdkError(error: RustSdkError): string {
  const step = typeof error.step === 'string' ? ` at ${error.step}` : '';
  const reason = typeof error.reason === 'string' ? ` (${error.reason})` : '';
  const fields =
    Array.isArray(error.fields) && error.fields.length > 0
      ? ` [${error.fields.map((f) => `${f.path}:${f.code}`).join(',')}]`
      : '';
  return `rust-sdk ${error.code}${step}${reason}${fields}`;
}

type ErrorContext = 'verify' | 'sign' | 'cid' | 'canonicalize' | 'didKeyEncode' | 'didKeyDecode';

function mapSdkError(error: RustSdkError, context: ErrorContext): PortErrorCode {
  const reason = typeof error.reason === 'string' ? error.reason : null;
  const step = typeof error.step === 'string' ? error.step : null;
  const hasFields = Array.isArray(error.fields) && error.fields.length > 0;

  switch (error.code) {
    case 'FED_SIGNATURE_INVALID':
      if (context === 'didKeyEncode' && (reason === 'invalid_length' || reason === 'invalid_public_key_length')) {
        return 'PORT_DID_UNSUPPORTED';
      }
      return 'PORT_SIGNATURE_INVALID';

    case 'FEDERATION_CID_MISMATCH':
      return 'PORT_CID_MISMATCH';

    case 'FEDERATION_DID_UNSUPPORTED':
      return 'PORT_DID_UNSUPPORTED';

    case 'UNSUPPORTED_SCHEMA_VERSION':
      return 'PORT_UNSUPPORTED_VERSION';

    case 'VALIDATION_FAILED':
      if (context === 'verify') {
        return step === 'VS03' || hasFields ? 'PORT_EXT_REJECTED' : 'PORT_INTERNAL';
      }
      if (context === 'sign') {
        if (reason === 'invalid_ext' || hasFields) return 'PORT_INVALID_INPUT';
        if (reason !== null && DRAFT_STRUCTURE_REASONS.has(reason)) return 'PORT_ENVELOPE_INVALID';
        return 'PORT_INTERNAL';
      }
      return 'PORT_INTERNAL';

    case 'FEDERATION_ENVELOPE_NOT_CANONICALIZABLE':
      if (reason !== null && LIMIT_REASONS.has(reason)) return 'PORT_LIMIT_EXCEEDED';
      if (context === 'sign' && reason === null && typeof error.message === 'string' && error.message.includes('[size]')) {
        return 'PORT_LIMIT_EXCEEDED';
      }
      if (context === 'verify') {
        if (reason === 'not_an_object' || reason === 'reserved_member') return 'PORT_ENVELOPE_INVALID';
        if (reason !== null && WIRE_SYNTAX_REASONS.has(reason)) return 'PORT_NOT_CANONICAL';
        if (step === 'VS04' || step === 'VS05') return 'PORT_ENVELOPE_INVALID';
        return 'PORT_INTERNAL';
      }
      if (context === 'sign') {
        if (reason !== null && VALUE_DOMAIN_REASONS.has(reason)) return 'PORT_CANONICALIZATION_FAILED';
        if (reason === null) return 'PORT_ENVELOPE_INVALID';
        return 'PORT_INTERNAL';
      }
      if (context === 'cid') {
        if (reason === 'not_an_object') return 'PORT_INVALID_INPUT';
        if (reason !== null && VALUE_DOMAIN_REASONS.has(reason)) return 'PORT_CANONICALIZATION_FAILED';
        return 'PORT_ENVELOPE_INVALID';
      }
      return 'PORT_INTERNAL';

    case 'CODEC_REJECTED':
      if (reason !== null && LIMIT_REASONS.has(reason)) return 'PORT_LIMIT_EXCEEDED';
      if (context === 'canonicalize' || context === 'cid' || context === 'sign') {
        if (reason !== null && VALUE_DOMAIN_REASONS.has(reason)) return 'PORT_CANONICALIZATION_FAILED';
      }
      return 'PORT_INTERNAL';

    case 'INTERNAL':
      return 'PORT_INTERNAL';

    default:
      return 'PORT_INTERNAL';
  }
}

function fromSdkFailure(error: RustSdkError, context: ErrorContext): PortResult<never> {
  return portErr(mapSdkError(error, context), describeSdkError(error), error);
}

function fromSnapshotError(e: unknown, what: string): PortResult<never> {
  if (!(e instanceof SnapshotError)) throw e;
  switch (e.kind) {
    case 'not-record':
      return portErr('PORT_INVALID_INPUT', `${what} must be a plain object`);
    case 'member':
      return portErr('PORT_ENVELOPE_INVALID', `${what}: ${e.message}: refusing to drop it silently`);
    case 'limit':
      return portErr('PORT_LIMIT_EXCEEDED', `${what}: ${e.message}`);
    case 'domain':
      return portErr('PORT_CANONICALIZATION_FAILED', `${what} is not canonical JSON: ${e.message}`);
  }
}

async function guard<T>(fn: () => PortResult<T> | Promise<PortResult<T>>): Promise<PortResult<T>> {
  try {
    return await fn();
  } catch (e) {
    return portErr('PORT_INTERNAL', `rust-sdk adapter threw ${e instanceof Error ? e.name : typeof e}`, e);
  }
}

function snapshotDraft(draft: unknown): PortResult<Record<string, unknown>> {
  let snap: Record<string, unknown>;
  try {
    snap = snapshotRecord(draft, MAX_ENVELOPE_DEPTH, {
      allowedKeys: DRAFT_KEY_SET,
      forbiddenKeys: RESERVED_KEYS,
      undefinedIsAbsent: true,
    });
  } catch (e) {
    return fromSnapshotError(e, 'draft');
  }
  for (const key of REQUIRED_DRAFT_KEYS) {
    if (!Object.hasOwn(snap, key)) return portErr('PORT_ENVELOPE_INVALID', `draft.${key} is required`);
  }
  if (typeof snap['author'] !== 'string') return portErr('PORT_ENVELOPE_INVALID', 'draft.author must be a string');
  return portOk(snap);
}

function parseVerifiedObject(canonicalJson: unknown): SignedEnvelope | null {
  if (typeof canonicalJson !== 'string') return null;
  try {
    const parsed: unknown = JSON.parse(canonicalJson);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed as SignedEnvelope;
  } catch {
    return null;
  }
}

const TOMBSTONE_REFUSALS: Readonly<Record<string, TombstoneEffectOutcome['effect']>> = Object.freeze({
  FEDERATION_TOMBSTONE_UNAUTHORIZED: 'refused_unauthorized',
  VALIDATION_FAILED: 'refused_invalid',
  RATE_LIMITED: 'refused_pending_limit',
});
const VALID_TOMBSTONE_EFFECTS: ReadonlySet<string> = new Set([
  'delete',
  'pending_target',
  'remove_from_index',
  'advisory',
]);

function mapChainError(error: RustSdkError, operation: ChainOperation): ExtensionErrorCode {
  if (typeof error.step === 'string') return mapSdkError(error, 'verify');
  if (error.code === 'FEDERATION_BUFFER_FULL') return 'PORT_BUFFER_FULL';
  // Chain state is validated before the call, so for chainDecide this is the envelope's chain metadata.
  if (error.code === 'VALIDATION_FAILED') return operation === 'chainDecide' ? 'PORT_ENVELOPE_INVALID' : 'PORT_INVALID_INPUT';
  if (error.code === 'CODEC_REJECTED' && error.reason !== null) {
    if (LIMIT_REASONS.has(error.reason)) return 'PORT_LIMIT_EXCEEDED';
    if (VALUE_DOMAIN_REASONS.has(error.reason)) return 'PORT_INVALID_INPUT';
  }
  return 'PORT_INTERNAL';
}

/** The object value of a successful binding call, or the failure to report. */
function readValue(
  res: unknown,
  what: string,
  toCode: (error: RustSdkError) => ExtensionErrorCode,
): ExtensionResult<Record<string, unknown>> {
  if (!isResultEnvelope(res)) return extensionErr('PORT_INTERNAL', `rust-sdk ${what} returned malformed envelope`);
  if (!res.ok) return extensionErr(toCode(res.error), describeSdkError(res.error), res.error);
  if (res.value === null || typeof res.value !== 'object') return extensionErr('PORT_INTERNAL', `rust-sdk ${what} returned malformed value`);
  return { ok: true, value: res.value as Record<string, unknown> };
}

function mapBatchError(error: RustSdkError): ExtensionErrorCode {
  if (typeof error.step === 'string') return error.reason === 'lone_surrogate' ? 'PORT_CANONICALIZATION_FAILED' : mapSdkError(error, 'verify');
  if (error.code === 'FEDERATION_REQUEST_SIGNATURE_INVALID' || error.code === 'VALIDATION_FAILED') return 'PORT_INVALID_INPUT';
  return 'PORT_INTERNAL';
}

/**
 * Creates a portable `ProtocolPort` backed by the compiled Rust SDK (`classrupted-wasm`).
 */
export function createRustSdkPort(bindings: RustSdkWasmBindings, options: RustSdkPortOptions = {}): ExtendedProtocolPort {
  if (bindings === null || typeof bindings !== 'object') {
    throw new TypeError('createRustSdkPort requires an initialized RustSdkWasmBindings object');
  }
  for (const method of REQUIRED_BINDING_METHODS) {
    if (typeof bindings[method] !== 'function') {
      throw new TypeError(`RustSdkWasmBindings is missing required method ${method}()`);
    }
  }
  const profile: RustSdkEnvelopeProfile = options.profile ?? 'compat';
  if (profile !== 'compat' && profile !== 'portable') {
    throw new TypeError('RustSdkPortOptions.profile must be "compat" or "portable"');
  }
  const strictDidKeys = options.strictDidKeys === true;

  async function runInfo(): Promise<PortInfo> {
    try {
      const res = bindings.sdkInfo();
      if (
        isResultEnvelope(res) &&
        res.ok &&
        res.value !== null &&
        typeof res.value === 'object' &&
        typeof (res.value as RustSdkInfoValue).protocolVersion === 'number' &&
        typeof (res.value as RustSdkInfoValue).sdkVersion === 'string'
      ) {
        const info = res.value as RustSdkInfoValue;
        return {
          implementation: RUST_SDK_ADAPTER_CONTRACT.id,
          protocolVersion: info.protocolVersion,
          sdkVersion: info.sdkVersion,
        };
      }
    } catch {
      // Fall through to safe contract fallback (info() must never reject).
    }
    return {
      implementation: RUST_SDK_ADAPTER_CONTRACT.id,
      protocolVersion: RUST_SDK_ADAPTER_CONTRACT.protocolVersion,
      sdkVersion: null,
    };
  }

  function runCanonicalize(value: unknown): Promise<PortResult<Uint8Array>> {
    return guard(() => {
      let snap: unknown;
      try {
        snap = snapshotValue(value, MAX_ENVELOPE_DEPTH);
      } catch (e) {
        return fromSnapshotError(e, 'value');
      }
      if (hasNonFiniteNumber(snap)) {
        return portErr('PORT_CANONICALIZATION_FAILED', 'value contains a non-finite number');
      }
      const rawJson = JSON.stringify(snap);
      if (typeof rawJson !== 'string') {
        return portErr('PORT_CANONICALIZATION_FAILED', 'value is not canonical JSON');
      }
      const res = bindings.canonicalizeJson(rawJson);
      if (!isResultEnvelope(res)) {
        return portErr('PORT_INTERNAL', 'rust-sdk canonicalizeJson returned malformed envelope');
      }
      if (!res.ok) return fromSdkFailure(res.error, 'canonicalize');
      if (res.value === null || typeof res.value !== 'object' || typeof (res.value as RustSdkCanonicalJsonValue).canonical !== 'string') {
        return portErr('PORT_INTERNAL', 'rust-sdk canonicalizeJson returned malformed value');
      }
      return portOk(textEncoder.encode((res.value as RustSdkCanonicalJsonValue).canonical));
    });
  }

  function runHash(bytes: Uint8Array): Promise<PortResult<string>> {
    return guard(() => {
      if (!isBytes(bytes)) return portErr('PORT_INVALID_INPUT', 'bytes must be a Uint8Array');
      const res = bindings.sha256Base64url(bytes);
      if (!isResultEnvelope(res)) {
        return portErr('PORT_INTERNAL', 'rust-sdk sha256Base64url returned malformed envelope');
      }
      if (!res.ok) return fromSdkFailure(res.error, 'canonicalize');
      if (typeof res.value !== 'string') {
        return portErr('PORT_INTERNAL', 'rust-sdk sha256Base64url returned non-string digest');
      }
      return portOk(res.value);
    });
  }

  function runCidOf(envelope: EnvelopeDraft | Readonly<Record<string, unknown>>): Promise<PortResult<string>> {
    return guard(() => {
      let snap: Record<string, unknown>;
      try {
        snap = snapshotRecord(envelope, MAX_ENVELOPE_DEPTH, {
          forbiddenKeys: RESERVED_KEYS,
          skipKeys: CID_AND_SIG,
        });
      } catch (e) {
        return fromSnapshotError(e, 'envelope');
      }
      if (hasNonFiniteNumber(snap)) {
        return portErr('PORT_CANONICALIZATION_FAILED', 'envelope contains a non-finite number');
      }
      const res = bindings.cidOfEnvelope(JSON.stringify(snap));
      if (!isResultEnvelope(res)) {
        return portErr('PORT_INTERNAL', 'rust-sdk cidOfEnvelope returned malformed envelope');
      }
      if (!res.ok) return fromSdkFailure(res.error, 'cid');
      if (res.value === null || typeof res.value !== 'object' || typeof (res.value as RustSdkCidValue).cid !== 'string') {
        return portErr('PORT_INTERNAL', 'rust-sdk cidOfEnvelope returned malformed value');
      }
      return portOk((res.value as RustSdkCidValue).cid);
    });
  }

  function runEncodeDid(publicKey: Uint8Array): Promise<PortResult<string>> {
    return guard(() => {
      if (!isBytes(publicKey)) return portErr('PORT_INVALID_INPUT', 'publicKey must be a Uint8Array');
      const res = bindings.didKeyEncode(publicKey);
      if (!isResultEnvelope(res)) {
        return portErr('PORT_INTERNAL', 'rust-sdk didKeyEncode returned malformed envelope');
      }
      if (!res.ok) return fromSdkFailure(res.error, 'didKeyEncode');
      if (res.value === null || typeof res.value !== 'object' || typeof (res.value as RustSdkDidValue).did !== 'string') {
        return portErr('PORT_INTERNAL', 'rust-sdk didKeyEncode returned malformed value');
      }
      return portOk((res.value as RustSdkDidValue).did);
    });
  }

  function runDecodeDid(did: string): Promise<PortResult<Uint8Array>> {
    return guard(() => {
      if (typeof did !== 'string') return portErr('PORT_INVALID_INPUT', 'did must be a string');
      const res = strictDidKeys ? bindings.didKeyDecodeStrict(did) : bindings.didKeyDecode(did);
      if (!isResultEnvelope(res)) {
        return portErr('PORT_INTERNAL', 'rust-sdk didKeyDecode returned malformed envelope');
      }
      if (!res.ok) return fromSdkFailure(res.error, 'didKeyDecode');
      if (
        res.value === null ||
        typeof res.value !== 'object' ||
        !isBytes((res.value as RustSdkDecodedDidKeyValue).publicKey)
      ) {
        return portErr('PORT_INTERNAL', 'rust-sdk didKeyDecode returned malformed value');
      }
      // Fresh copy every call so outputs are never aliased across calls or with WASM buffers.
      return portOk(Uint8Array.from((res.value as RustSdkDecodedDidKeyValue).publicKey));
    });
  }

  function runSignEnvelope(draft: EnvelopeDraft, secretKey: Uint8Array): Promise<PortResult<SignedEnvelope>> {
    return guard(() => {
      if (!isBytes(secretKey) || secretKey.length !== 32) {
        return portErr('PORT_INVALID_INPUT', 'secretKey must be a 32-byte Uint8Array');
      }
      const snap = snapshotDraft(draft);
      if (!snap.ok) return snap;
      if (snap.value['v'] !== 1) {
        return portErr('PORT_UNSUPPORTED_VERSION', 'envelope v must be 1');
      }
      if (hasNonFiniteNumber(snap.value)) {
        return portErr('PORT_CANONICALIZATION_FAILED', 'draft contains a non-finite number');
      }

      const wasmDraft: Record<string, unknown> = {
        type: snap.value['type'],
        author: snap.value['author'],
        createdAt: snap.value['createdAt'],
        seq: snap.value['seq'],
        prev: snap.value['prev'],
        payload: snap.value['payload'],
      };
      if (Object.hasOwn(snap.value, 'ext')) {
        wasmDraft['ext'] = snap.value['ext'];
      }

      const res = bindings.signEnvelope(JSON.stringify(wasmDraft), secretKey, {
        profile,
        strictDidKeys,
      });
      if (!isResultEnvelope(res)) {
        return portErr('PORT_INTERNAL', 'rust-sdk signEnvelope returned malformed envelope');
      }
      if (!res.ok) return fromSdkFailure(res.error, 'sign');
      if (res.value === null || typeof res.value !== 'object') {
        return portErr('PORT_INTERNAL', 'rust-sdk signEnvelope returned malformed value');
      }
      const signedVal = res.value as RustSdkSignedEnvelopeValue;
      if (typeof signedVal.cid !== 'string' || typeof signedVal.sig !== 'string') {
        return portErr('PORT_INTERNAL', 'rust-sdk signEnvelope returned incomplete metadata');
      }
      const parsed = parseVerifiedObject(signedVal.canonical);
      if (
        parsed === null ||
        parsed['cid'] !== signedVal.cid ||
        parsed['sig'] !== signedVal.sig ||
        Object.hasOwn(parsed, '__proto__')
      ) {
        return portErr('PORT_INTERNAL', 'rust-sdk signEnvelope returned inconsistent canonical envelope JSON');
      }
      return portOk(deepFreeze(parsed));
    });
  }

  function runVerifyEnvelope(raw: string | Uint8Array, opts?: VerifyOptions): Promise<PortResult<PortVerifiedEnvelope>> {
    return guard(() => {
      if (typeof raw !== 'string' && !isBytes(raw)) {
        return portErr('PORT_INVALID_INPUT', 'raw must be a string or Uint8Array');
      }
      const asked: unknown = opts?.understoodExt;
      let understood: string[] | undefined;
      if (asked !== undefined) {
        if (!Array.isArray(asked)) return portErr('PORT_INVALID_INPUT', 'understoodExt must be an array');
        let copy: unknown;
        try {
          copy = snapshotValue(asked, 1);
        } catch {
          return portErr('PORT_INVALID_INPUT', 'understoodExt must be a plain array of strings');
        }
        if (!(copy as unknown[]).every((x) => typeof x === 'string')) {
          return portErr('PORT_INVALID_INPUT', 'understoodExt must be an array of strings');
        }
        // Valid UTF-8 wire ext keys can never match an unpaired UTF-16 surrogate; drop unmatchable entries
        // before JSON-encoding options so Rust serde_json never rejects caller options with PORT_INTERNAL.
        understood = (copy as string[]).filter((s) => !hasLoneSurrogate(s));
      }

      if (typeof raw === 'string') {
        if (raw.length > MAX_RAW_WIRE_BYTES) {
          return portErr('PORT_LIMIT_EXCEEDED', 'raw wire input exceeds limit');
        }
        if (hasLoneSurrogate(raw)) {
          return portErr('PORT_NOT_CANONICAL', 'raw wire string contains an unpaired UTF-16 surrogate');
        }
      }

      const verifyOpts: RustSdkVerifyOptions = {
        nowMs: 0,
        profile,
        strictDidKeys,
        rejectReservedProto: true,
        ...(understood !== undefined ? { understoodExt: understood } : {}),
      };
      const res =
        typeof raw === 'string'
          ? bindings.verifyEnvelopeText(raw, verifyOpts)
          : bindings.verifyEnvelopeBytes(raw, verifyOpts);
      if (!isResultEnvelope(res)) {
        return portErr('PORT_INTERNAL', 'rust-sdk verifyEnvelope returned malformed envelope');
      }
      if (!res.ok) return fromSdkFailure(res.error, 'verify');
      if (res.value === null || typeof res.value !== 'object') {
        return portErr('PORT_INTERNAL', 'rust-sdk verifyEnvelope returned malformed value');
      }
      const v = res.value as RustSdkVerifiedEnvelopeValue;
      if (typeof v.cid !== 'string' || typeof v.author !== 'string' || typeof v.signerKey !== 'string') {
        return portErr('PORT_INTERNAL', 'rust-sdk verifyEnvelope returned incomplete metadata');
      }
      const envelope = parseVerifiedObject(v.canonical);
      if (
        envelope === null ||
        envelope['cid'] !== v.cid ||
        envelope['author'] !== v.author ||
        typeof envelope['sig'] !== 'string' ||
        Object.hasOwn(envelope, '__proto__')
      ) {
        return portErr('PORT_INTERNAL', 'rust-sdk verifyEnvelope returned inconsistent canonical envelope JSON');
      }
      return portOk(
        deepFreeze<PortVerifiedEnvelope>({
          cid: v.cid,
          author: v.author,
          signerKey: v.signerKey,
          signerIsAuthor: v.signerKey === v.author,
          envelope,
        }),
      );
    });
  }

  const unsupported = (operation: string): ExtensionResult<never> =>
    extensionErr('PORT_UNSUPPORTED', `these bindings do not provide ${operation}`);

  function runBuildRelayBatch(input: RelayBatchInput, secretKey: Uint8Array): Promise<ExtensionResult<SignedRelayBatch>> {
    return guardExtension<SignedRelayBatch>('rust-sdk', () => {
      if (typeof bindings.buildRelayBatch !== 'function') return unsupported('buildRelayBatch');
      if (!isBytes(secretKey) || secretKey.length !== 32) return extensionErr('PORT_INVALID_INPUT', 'secretKey must be a 32-byte Uint8Array');
      const snap = snapshotRelayBatch(input);
      if (!snap.ok) return extensionErr(snap.code, snap.message);
      const { targetUri, keyid, batchId, nowMs, expiresInSec, envelopes } = snap.value as unknown as RelayBatchInput;
      const request = JSON.stringify({
        targetUri,
        keyid,
        batchId,
        nowMs,
        ...(expiresInSec === undefined ? {} : { expiresInSec }),
        envelopes: envelopes.map((e) => JSON.stringify(e)),
      });
      const res = readValue(bindings.buildRelayBatch(request, secretKey), 'buildRelayBatch', mapBatchError);
      if (!res.ok) return res;
      const { body, signatureInput, signature, contentDigest } = res.value;
      if (typeof body !== 'string' || typeof signatureInput !== 'string' || typeof signature !== 'string' || typeof contentDigest !== 'string') {
        return extensionErr('PORT_INTERNAL', 'rust-sdk buildRelayBatch returned incomplete value');
      }
      const headers = Object.freeze({ 'Signature-Input': signatureInput, Signature: signature, 'Content-Digest': contentDigest });
      return { ok: true, value: Object.freeze({ method: 'POST', targetUri, headers, body: textEncoder.encode(body) }) };
    });
  }

  function runChain<T>(
    operation: Exclude<ChainOperation, 'chainDecide'>,
    input: unknown,
    convert: (value: Record<string, unknown>) => unknown = (value) => value,
  ): Promise<ExtensionResult<T>> {
    return guardExtension<T>('rust-sdk', () => {
      const call = bindings[operation];
      if (typeof call !== 'function') return unsupported(operation);
      const snap = snapshotChainInput(operation, input);
      if (!snap.ok) return extensionErr(snap.code, snap.message);
      const res = readValue(call.call(bindings, JSON.stringify(snap.value)), operation, (e) => mapChainError(e, operation));
      if (!res.ok) return res;
      const converted = convert(res.value);
      if (converted === null) return extensionErr('PORT_INTERNAL', `rust-sdk ${operation} returned malformed value`);
      return { ok: true, value: deepFreeze(converted) as T };
    });
  }

  function runChainDecide(raw: string, input: ChainDecideInput) {
    return guardExtension<never>('rust-sdk', () => {
      if (typeof bindings.chainDecide !== 'function') return unsupported('chainDecide');
      const snap = snapshotChainInput('chainDecide', input);
      if (!snap.ok) return extensionErr(snap.code, snap.message);
      if (typeof raw !== 'string') return extensionErr('PORT_INVALID_INPUT', 'raw must be a string');
      if (raw.length > MAX_RAW_WIRE_BYTES) return extensionErr('PORT_LIMIT_EXCEEDED', 'raw wire input exceeds limit');
      if (hasLoneSurrogate(raw)) return extensionErr('PORT_NOT_CANONICAL', 'raw wire string contains an unpaired UTF-16 surrogate');
      const verifyOpts: RustSdkVerifyOptions = { nowMs: snap.value['nowMs'] as number, profile, strictDidKeys, rejectReservedProto: true };
      const res = readValue(bindings.chainDecide(raw, JSON.stringify(snap.value), verifyOpts), 'chainDecide', (e) => mapChainError(e, 'chainDecide'));
      return res.ok ? { ok: true, value: deepFreeze(res.value) as never } : res;
    });
  }

  return Object.freeze<ExtendedProtocolPort>({
    buildRelayBatch: runBuildRelayBatch,
    chainDecide: runChainDecide,
    chainDrain: (input) => runChain('chainDrain', input),
    chainExpired: (input) => runChain('chainExpired', input),
    chainVerify: (input) => runChain('chainVerify', input),
    tombstoneEffect: (input) =>
      runChain('tombstoneEffect', input, (v) => {
        if (typeof v['error'] === 'string') {
          const mapped = TOMBSTONE_REFUSALS[v['error']];
          return mapped === undefined ? null : { effect: mapped };
        }
        return typeof v['effect'] === 'string' && VALID_TOMBSTONE_EFFECTS.has(v['effect']) ? { effect: v['effect'] } : null;
      }),
    checkRecordTime: (input) =>
      runChain('checkRecordTime', input, (v) => {
        if (typeof v['valid'] !== 'boolean') return null;
        if (v['reason'] !== undefined && v['reason'] !== 'in_future' && v['reason'] !== 'too_old') return null;
        return v;
      }),
    recordSupersedes: (input) =>
      runChain('recordSupersedes', input, (v) => (typeof v['supersedes'] === 'boolean' ? v : null)),
    info: runInfo,
    canonicalize: runCanonicalize,
    sha256Base64url: runHash,
    cidOf: runCidOf,
    didKeyEncode: runEncodeDid,
    didKeyDecode: runDecodeDid,
    signEnvelope: runSignEnvelope,
    verifyEnvelope: runVerifyEnvelope,
  });
}
