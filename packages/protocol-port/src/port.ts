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

export interface VerifiedEnvelope {
  readonly cid: string;
  readonly author: string;
  /** ext.signerKey when present, else author. */
  readonly signerKey: string;
}

export interface VerifyOptions {
  /** Extension names the caller understands; any other name in ext.crit is rejected (PORT_INVALID_INPUT). */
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
  /** Ed25519 over JCS(envelope minus sig). secretKey = 32-byte seed. Deterministic. */
  signEnvelope(draft: EnvelopeDraft, secretKey: Uint8Array): Promise<PortResult<SignedEnvelope>>;
  /**
   * Verify a wire envelope (strict JSON text or its UTF-8 bytes). Check order is part of the contract:
   * strict parse/limits -> ext rules -> version -> structure -> author/signerKey did -> sig format -> cid -> signature.
   */
  verifyEnvelope(raw: string | Uint8Array, opts?: VerifyOptions): Promise<PortResult<VerifiedEnvelope>>;
}
