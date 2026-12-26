import { sha256Hex } from '@classrup/kernel';
import {
  decodeBase64url,
  ed25519GetPublicKey,
  ed25519Sign,
  ed25519VerifyStrict,
  encodeBase64url,
  publicKeyFromDid,
} from '@classrup/security';
import { unseal } from '@classrup/identity';
import {
  ENVELOPE_ERROR_CODES,
  strictCanonicalJson,
  type Envelope,
  type EnvelopeInput,
  type VerificationOptions,
  type VerifiedEnvelope,
} from '@classrup/federation';

const encoder = new TextEncoder();
const CID = /^sha256-[a-f0-9]{64}$/;
const ED25519_ALGO_ID = new Uint8Array([0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70]);
const ED25519_PRIVATE_KEY_HEADER = new Uint8Array([0x04, 0x22, 0x04, 0x20]);

interface CanonicalLimits {
  readonly maxBytes?: number;
  readonly maxNodes?: number;
}

function envelopeError(message: keyof typeof ENVELOPE_ERROR_CODES): Error {
  return Object.defineProperty(new Error(message), 'code', { value: ENVELOPE_ERROR_CODES[message] });
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    for (const item of Object.values(value)) deepFreeze(item);
    Object.freeze(value);
  }
  return value;
}

function bytesEqualAt(buffer: Uint8Array, offset: number, expected: Uint8Array): boolean {
  if (offset + expected.length > buffer.length) return false;
  for (let i = 0; i < expected.length; i += 1) {
    if (buffer[offset + i] !== expected[i]) return false;
  }
  return true;
}

function readDerLength(bytes: Uint8Array, offset: number): { readonly length: number; readonly next: number } {
  if (offset >= bytes.length) throw new Error('Invalid identity');
  const first = bytes[offset]!;
  if (first < 0x80) return { length: first, next: offset + 1 };
  const octetCount = first & 0x7f;
  if (octetCount === 0 || octetCount > 2 || offset + 1 + octetCount > bytes.length) {
    throw new Error('Invalid identity');
  }
  let length = 0;
  for (let i = 0; i < octetCount; i += 1) {
    length = (length << 8) | bytes[offset + 1 + i]!;
  }
  if (length < 0x80 || (octetCount === 2 && length < 0x100)) {
    throw new Error('Invalid identity');
  }
  return { length, next: offset + 1 + octetCount };
}

/**
 * Extracts the 32-byte RFC 8032 Ed25519 seed from an RFC 8410 PKCS#8 PrivateKeyInfo
 * structure (v1 48-byte or v2 with optional trailing attributes/publicKey).
 */
export function extractEd25519SeedFromPkcs8(pkcs8: Uint8Array): Uint8Array {
  if (!(pkcs8 instanceof Uint8Array) || pkcs8.length < 48 || pkcs8[0] !== 0x30) {
    throw new Error('Invalid identity');
  }
  const outer = readDerLength(pkcs8, 1);
  if (outer.next + outer.length !== pkcs8.length) {
    throw new Error('Invalid identity');
  }
  let offset = outer.next;
  if (offset + 3 > pkcs8.length || pkcs8[offset] !== 0x02 || pkcs8[offset + 1] !== 0x01) {
    throw new Error('Invalid identity');
  }
  const version = pkcs8[offset + 2]!;
  if (version !== 0x00 && version !== 0x01) {
    throw new Error('Invalid identity');
  }
  offset += 3;
  if (!bytesEqualAt(pkcs8, offset, ED25519_ALGO_ID)) {
    throw new Error('Invalid identity');
  }
  offset += ED25519_ALGO_ID.length;
  if (!bytesEqualAt(pkcs8, offset, ED25519_PRIVATE_KEY_HEADER)) {
    throw new Error('Invalid identity');
  }
  offset += ED25519_PRIVATE_KEY_HEADER.length;
  if (offset + 32 > pkcs8.length) {
    throw new Error('Invalid identity');
  }
  const seedStart = offset;
  offset += 32;
  if (version === 0x00) {
    if (offset !== pkcs8.length) throw new Error('Invalid identity');
  } else {
    // RFC 8410 v2 allows optional context-specific [0] attributes and [1] publicKey.
    while (offset < pkcs8.length) {
      const tag = pkcs8[offset]!;
      if (tag !== 0xa0 && tag !== 0x81) throw new Error('Invalid identity');
      const field = readDerLength(pkcs8, offset + 1);
      offset = field.next + field.length;
      if (offset > pkcs8.length) throw new Error('Invalid identity');
    }
  }
  return pkcs8.slice(seedStart, seedStart + 32);
}

/**
 * Authenticates the passphrase against the stored protected identity and returns a
 * freshly copied 32-byte Ed25519 signing seed verified against expectedPrincipal.
 * Callers MUST zeroize the returned buffer in a finally block.
 */
export async function unsealVerifiedSigningSeed(
  input: unknown,
  passphrase: string,
  expectedPrincipal: string,
): Promise<Uint8Array> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('Invalid identity');
  }
  const source = input as Record<string, unknown>;
  const proto = Object.getPrototypeOf(source);
  if (
    (proto !== Object.prototype && proto !== null) ||
    Reflect.ownKeys(source).some(key => {
      if (typeof key !== 'string') return true;
      const descriptor = Object.getOwnPropertyDescriptor(source, key);
      return !descriptor?.enumerable || !('value' in descriptor);
    })
  ) {
    throw new Error('Invalid identity');
  }
  const value = { ...source };
  if (
    Object.keys(value).sort().join(',') !== 'format,principal,secret' ||
    value.format !== 'classrup.identity-key/v1' ||
    typeof value.principal !== 'string'
  ) {
    throw new Error('Invalid identity');
  }
  const expectedPublicKey = publicKeyFromDid(value.principal);
  if (value.principal !== expectedPrincipal) {
    throw new Error('Identity key mismatch');
  }
  const pkcs8 = await unseal(value.secret, passphrase);
  try {
    const seed = extractEd25519SeedFromPkcs8(pkcs8);
    const derivedPublicKey = ed25519GetPublicKey(seed);
    let diff = derivedPublicKey.length ^ expectedPublicKey.length;
    for (let i = 0; i < derivedPublicKey.length; i += 1) {
      diff |= derivedPublicKey[i]! ^ expectedPublicKey[i]!;
    }
    if (diff !== 0) {
      seed.fill(0);
      throw new Error('Identity key mismatch');
    }
    return seed;
  } finally {
    pkcs8.fill(0);
  }
}

function parseVaultEnvelope(input: unknown, limits: CanonicalLimits): Envelope {
  const value = JSON.parse(strictCanonicalJson(input, limits)) as Record<string, unknown>;
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.keys(value).sort().join(',') !== 'author,cid,createdAt,ext,payload,prev,seq,sig,type,v'
  ) {
    throw envelopeError('Invalid envelope fields');
  }
  if (value.v !== 1 || typeof value.type !== 'string' || !/^classrup\.[a-z][a-z0-9_.]{0,100}\/v1$/.test(value.type)) {
    throw envelopeError('Unsupported envelope type/version');
  }
  if (typeof value.cid !== 'string' || !CID.test(value.cid) || typeof value.author !== 'string') {
    throw envelopeError('Invalid envelope identity');
  }
  publicKeyFromDid(value.author);
  if (
    typeof value.createdAt !== 'string' ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value.createdAt) ||
    !Number.isFinite(Date.parse(value.createdAt)) ||
    new Date(value.createdAt).toISOString() !== value.createdAt
  ) {
    throw envelopeError('Invalid timestamp');
  }
  if (!Number.isSafeInteger(value.seq) || (value.seq as number) < 1) {
    throw envelopeError('Invalid sequence');
  }
  if (value.seq === 1 ? value.prev !== null : typeof value.prev !== 'string' || !CID.test(value.prev)) {
    throw envelopeError('Invalid previous CID');
  }
  if (!value.ext || typeof value.ext !== 'object' || Array.isArray(value.ext)) {
    throw envelopeError('Invalid extensions');
  }
  if (decodeBase64url(value.sig, 64).length !== 64) {
    throw envelopeError('Invalid signature encoding');
  }
  return value as unknown as Envelope;
}

/**
 * Verifies a vault backup or attachment-manifest envelope using strict RFC 8032 Ed25519
 * verification from @classrup/security without invoking engine-specific WebCrypto Ed25519.
 * WPEWebKit/WebKitGTK (libgcrypt) fails or aborts on SubtleCrypto Ed25519 messages >= ~64 KiB.
 */
export async function verifyVaultEnvelope(
  input: unknown,
  options: VerificationOptions = {},
): Promise<VerifiedEnvelope> {
  const limits: CanonicalLimits = { maxBytes: options.maxBytes, maxNodes: options.maxNodes };
  const envelope = parseVaultEnvelope(input, limits);
  if (options.expectedType !== undefined && envelope.type !== options.expectedType) {
    throw envelopeError('Wrong statement type');
  }
  if (options.expectedAuthor !== undefined && envelope.author !== options.expectedAuthor) {
    throw envelopeError('Unauthorized author');
  }
  const now = options.now ?? Date.now();
  if (!Number.isFinite(now) || (options.maxAgeMs !== undefined && (!Number.isFinite(options.maxAgeMs) || options.maxAgeMs < 0))) {
    throw envelopeError('Invalid verification clock');
  }
  const issued = Date.parse(envelope.createdAt);
  if (issued > now + 5 * 60 * 1000 || (options.maxAgeMs !== undefined && now - issued > options.maxAgeMs)) {
    throw envelopeError('Statement outside validity window');
  }
  const { cid: _cid, sig, ...body } = envelope;
  const computedCid = `sha256-${await sha256Hex(strictCanonicalJson(body, limits))}`;
  if (computedCid !== envelope.cid) {
    throw envelopeError('CID mismatch');
  }
  const unsigned = { ...body, cid: envelope.cid };
  const signature = decodeBase64url(sig, 64);
  const signedBytes = encoder.encode(strictCanonicalJson(unsigned, limits));
  const publicKey = publicKeyFromDid(envelope.author);
  if (!ed25519VerifyStrict(signature, signedBytes, publicKey)) {
    throw envelopeError('Invalid signature');
  }
  return deepFreeze(envelope) as VerifiedEnvelope;
}

/**
 * Signs a vault backup or attachment-manifest envelope using pure RFC 8032 Ed25519
 * from @classrup/security, avoiding WebKit/libgcrypt's ~64 KiB SubtleCrypto Ed25519 crash
 * while emitting envelopes bit-for-bit identical to @classrup/federation's signEnvelope.
 */
export async function signVaultEnvelope(
  principal: string,
  seed: Uint8Array,
  input: EnvelopeInput,
  options: CanonicalLimits = {},
): Promise<VerifiedEnvelope> {
  if (!(seed instanceof Uint8Array) || seed.length !== 32) {
    throw new Error('Invalid identity');
  }
  const limits: CanonicalLimits = { maxBytes: options.maxBytes, maxNodes: options.maxNodes };
  const body = JSON.parse(strictCanonicalJson({
    v: 1,
    author: principal,
    type: input.type,
    createdAt: input.createdAt,
    seq: input.seq,
    prev: input.prev,
    payload: input.payload,
    ext: input.ext ?? {},
  }, limits)) as Omit<Envelope, 'cid' | 'sig'>;
  const cid = `sha256-${await sha256Hex(strictCanonicalJson(body, limits))}`;
  const unsigned = { ...body, cid };
  const sig = encodeBase64url(ed25519Sign(encoder.encode(strictCanonicalJson(unsigned, limits)), seed));
  return verifyVaultEnvelope({ ...unsigned, sig }, { now: Date.parse(body.createdAt), ...limits });
}
