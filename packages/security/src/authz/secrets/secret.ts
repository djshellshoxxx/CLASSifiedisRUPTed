// Secret wrapper, constant-time comparison, and 256-bit relay access token hashing (F16.S01.M02 / PS-127).
// Isomorphic: zero node: imports.
import { appError, err, ok, type AppError, type Result } from '@classrup/kernel';
import { decodeBase64url, encodeBase64url, sha256 } from '../../cryptography/index.ts';

export const SECRET_REDACTED = '[REDACTED]' as const;
export const TOKEN_BYTES = 32;
export const TOKEN_BASE64URL_LENGTH = 43;

export type SecretSource = 'env' | 'file' | 'memory';
export type SecretKind = 'data-wrapping' | 'comparison' | 'signing';

export interface SecretMetadata {
  readonly name: string;
  readonly source: SecretSource;
  readonly bytes: number;
  readonly loadedAt: string;
  readonly kind: SecretKind;
  readonly version?: string;
}

export interface Secret {
  readonly name: string;
  readonly source: SecretSource;
  readonly bytes: number;
  readonly loadedAt: string;
  readonly kind: SecretKind;
  readonly version?: string;
  reveal(): string;
  revealBytes(): Uint8Array;
  metadata(): SecretMetadata;
  toString(): string;
  toJSON(): string;
  valueOf(): string;
  [Symbol.toPrimitive](): string;
}

const TEXT_ENCODER = new TextEncoder();
const SECRET_STORE = new WeakMap<object, { readonly value: string; readonly meta: SecretMetadata }>();
const INSPECT_SYMBOL = Symbol.for('nodejs.util.inspect.custom');

export function isSecret(value: unknown): value is Secret {
  return typeof value === 'object' && value !== null && SECRET_STORE.has(value);
}

/**
 * Wraps a secret string in an opaque container whose string, JSON, primitive,
 * and inspect forms always render as `[REDACTED]`. The raw secret is never stored
 * on object properties and is reachable only through `.reveal()` / `.revealBytes()`.
 */
export function createSecret(
  rawValue: string,
  meta: Omit<SecretMetadata, 'bytes'>,
): Secret {
  if (typeof rawValue !== 'string') {
    throw new TypeError('Secret value must be a string');
  }
  const byteLength = TEXT_ENCODER.encode(rawValue).length;
  const fullMeta: SecretMetadata = Object.freeze({
    name: meta.name,
    source: meta.source,
    bytes: byteLength,
    loadedAt: meta.loadedAt,
    kind: meta.kind,
    ...(meta.version !== undefined ? { version: meta.version } : {}),
  });

  const wrapper: Record<string | symbol, unknown> = {};
  const redacted = (): string => SECRET_REDACTED;

  Object.defineProperties(wrapper, {
    name: { value: fullMeta.name, enumerable: false, writable: false, configurable: false },
    source: { value: fullMeta.source, enumerable: false, writable: false, configurable: false },
    bytes: { value: fullMeta.bytes, enumerable: false, writable: false, configurable: false },
    loadedAt: { value: fullMeta.loadedAt, enumerable: false, writable: false, configurable: false },
    kind: { value: fullMeta.kind, enumerable: false, writable: false, configurable: false },
    version: { value: fullMeta.version, enumerable: false, writable: false, configurable: false },
    reveal: {
      value: (): string => SECRET_STORE.get(wrapper)!.value,
      enumerable: false,
      writable: false,
      configurable: false,
    },
    revealBytes: {
      value: (): Uint8Array => TEXT_ENCODER.encode(SECRET_STORE.get(wrapper)!.value),
      enumerable: false,
      writable: false,
      configurable: false,
    },
    metadata: {
      value: (): SecretMetadata => SECRET_STORE.get(wrapper)!.meta,
      enumerable: false,
      writable: false,
      configurable: false,
    },
    toString: { value: redacted, enumerable: false, writable: false, configurable: false },
    toJSON: { value: redacted, enumerable: false, writable: false, configurable: false },
    valueOf: { value: redacted, enumerable: false, writable: false, configurable: false },
    [Symbol.toPrimitive]: { value: redacted, enumerable: false, writable: false, configurable: false },
    [INSPECT_SYMBOL]: { value: redacted, enumerable: false, writable: false, configurable: false },
  });

  SECRET_STORE.set(wrapper, { value: rawValue, meta: fullMeta });
  return Object.freeze(wrapper) as unknown as Secret;
}

function toBytes(input: Uint8Array | string | Secret): Uint8Array | undefined {
  if (input instanceof Uint8Array) return input;
  if (typeof input === 'string') return TEXT_ENCODER.encode(input);
  if (isSecret(input)) return input.revealBytes();
  return undefined;
}

/**
 * Constant-time comparison (PS-127-04.R02).
 * Returns `false` immediately only when lengths mismatch; for equal lengths,
 * compares all bytes in time independent of content.
 */
export function equalConstantTime(
  a: Uint8Array | string | Secret,
  b: Uint8Array | string | Secret,
): boolean {
  const bytesA = toBytes(a);
  const bytesB = toBytes(b);
  if (!bytesA || !bytesB) return false;
  if (bytesA.length !== bytesB.length) return false;
  let diff = 0;
  for (let i = 0; i < bytesA.length; i++) {
    diff |= (bytesA[i] ?? 0) ^ (bytesB[i] ?? 0);
  }
  return diff === 0;
}

const HEX_CHARS = '0123456789abcdef';

export function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i] ?? 0;
    out += HEX_CHARS[b >>> 4]! + HEX_CHARS[b & 0x0f]!;
  }
  return out;
}

const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;

/**
 * Validates a 256-bit relay access token (43 canonical unpadded base64url chars)
 * and returns SHA-256 over its decoded 32 bytes (PS-127-01.R02, PS-127-02.R02 V05).
 */
export function hashTokenBytes(token: unknown): Result<Uint8Array, AppError> {
  if (typeof token !== 'string' || token.length !== TOKEN_BASE64URL_LENGTH || !TOKEN_RE.test(token)) {
    return err(appError('UNAUTHENTICATED'));
  }
  let decoded: Uint8Array;
  try {
    decoded = decodeBase64url(token, TOKEN_BYTES);
  } catch {
    return err(appError('UNAUTHENTICATED'));
  }
  if (decoded.length !== TOKEN_BYTES) {
    return err(appError('UNAUTHENTICATED'));
  }
  return ok(sha256(decoded));
}

export function hashToken(token: unknown): Result<string, AppError> {
  const digest = hashTokenBytes(token);
  return digest.ok ? ok(bytesToHex(digest.value)) : digest;
}

/** Generates a 256-bit random relay access token (43 unpadded base64url chars). */
export function generateToken(
  randomFill: (buf: Uint8Array) => void = (b) => {
    const tmp = new Uint8Array(b.length);
    globalThis.crypto.getRandomValues(tmp);
    b.set(tmp);
  },
): string {
  const buf = new Uint8Array(TOKEN_BYTES);
  randomFill(buf);
  return encodeBase64url(buf);
}
