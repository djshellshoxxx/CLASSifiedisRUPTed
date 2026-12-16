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
 * Result of a SUCCESSFUL verifyEnvelope. SECURITY: `ok` proves only "the key named by `signerKey` signed exactly these
 * bytes". It does NOT prove `author` wrote them: `author` is a CLAIM taken from the wire. Any key can sign an envelope
 * with `author` = a victim did and `ext.signerKey` = the attacker's own did; verification still succeeds.
 * Treat `author` as an authenticated identity ONLY when `signerIsAuthor` is true, or after you verified a delegation
 * from `signerKey` (device key, CTR-FED-001 FED-7) to `author` (principal) yourself. The port resolves no delegations.
 */
export interface VerifiedEnvelope {
  readonly cid: string;
  /** CLAIMED principal (wire `author`). Unauthenticated unless `signerIsAuthor` or you verified the delegation. */
  readonly author: string;
  /** ext.signerKey when present, else author. This is the key whose Ed25519 signature was actually verified. */
  readonly signerKey: string;
  /** `signerKey === author`: the author's own key signed it, so `author` is authenticated by the signature alone. */
  readonly signerIsAuthor: boolean;
}

export interface VerifyOptions {
  /** Extension names the caller understands; any other name in ext.crit is rejected (PORT_EXT_REJECTED). */
  readonly understoodExt?: readonly string[];
}

export interface ProtocolPort {
  info(): Promise<PortInfo>;
  /** RFC 8785 JCS bytes. Non-JSON-domain input (undefined, NaN, lone surrogate, cycles...) => PORT_NOT_CANONICAL. */
  canonicalize(value: unknown): Promise<PortResult<Uint8Array>>;
  /** unpadded base64url SHA-256 (43 chars). */
  sha256Base64url(bytes: Uint8Array): Promise<PortResult<string>>;
  /** cid = 'sha256-' + base64url(SHA-256(JCS(envelope minus sig and cid))). Input may carry cid/sig; they are ignored. */
  cidOf(envelope: EnvelopeDraft | Readonly<Record<string, unknown>>): Promise<PortResult<string>>;
  didKeyEncode(publicKey: Uint8Array): Promise<PortResult<string>>;
  didKeyDecode(did: string): Promise<PortResult<Uint8Array>>;
  /**
   * Ed25519 over JCS(envelope minus sig). secretKey = 32-byte seed. Deterministic.
   * Never mutates or freezes `draft`, `secretKey`, or anything reachable from them; the result shares no objects with `draft`.
   * Only the draft members v,type,author,createdAt,seq,prev,payload,ext exist: any OTHER enumerable top-level key is
   * rejected with PORT_NOT_CANONICAL (never silently dropped from the signed bytes). A non-JSON-domain value anywhere
   * in the draft (undefined member, NaN, Date, accessor, cycle...) is PORT_NOT_CANONICAL. An ext rule violation in the
   * draft is a CALLER bug: PORT_INVALID_INPUT.
   */
  signEnvelope(draft: EnvelopeDraft, secretKey: Uint8Array): Promise<PortResult<SignedEnvelope>>;
  /**
   * Verify a wire envelope (strict JSON text or its UTF-8 bytes). Check order is part of the contract:
   * strict parse/limits -> ext rules -> version -> structure -> author/signerKey did -> sig format -> cid -> signature.
   * Wire-side ext violations are verdicts about hostile input: PORT_EXT_REJECTED (never PORT_INVALID_INPUT).
   * SECURITY: ok does NOT authenticate `author`; read `VerifiedEnvelope.signerIsAuthor` (see that type).
   * Unknown top-level members are accepted when cid and signature cover them (JCS covers the whole envelope).
   */
  verifyEnvelope(raw: string | Uint8Array, opts?: VerifyOptions): Promise<PortResult<VerifiedEnvelope>>;
}
