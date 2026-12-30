// F16.S02.M01 / F08.S01.M01 isomorphic E2EE cryptography: deterministic Ed25519 -> X25519
// agreement derivation (RFC 7748 birational map), HKDF-SHA256 key derivation, XChaCha20-Poly1305
// message encryption, per-device key wrapping, and 256-byte bucketed sealed-sender wrappers.
import { xchacha20poly1305 } from '@noble/ciphers/chacha.js';
import { ed25519, x25519 } from '@noble/curves/ed25519.js';
import { appError, defineErrors, err, ok, type AppError, type Result } from '@classrup/kernel';
import { decodeBase64url, encodeBase64url, sha256 as primitiveDigest } from './primitives.ts';

function hmacDigest(key: Uint8Array, msg: Uint8Array): Uint8Array {
  const blockSize = 64;
  const k = key.length > blockSize ? primitiveDigest(key) : key;
  const ipad = new Uint8Array(blockSize + msg.length);
  const opad = new Uint8Array(blockSize + 32);
  ipad.fill(0x36, 0, blockSize);
  opad.fill(0x5c, 0, blockSize);
  for (let i = 0; i < k.length; i++) {
    ipad[i]! ^= k[i]!;
    opad[i]! ^= k[i]!;
  }
  ipad.set(msg, blockSize);
  const inner = primitiveDigest(ipad);
  opad.set(inner, blockSize);
  const out = primitiveDigest(opad);
  ipad.fill(0);
  opad.fill(0);
  inner.fill(0);
  return out;
}

/** RFC 5869 HKDF-SHA256 (single 32-byte block) routed through the single DIV-05 digest primitive. */
function hkdf32(ikm: Uint8Array, salt: Uint8Array, info: Uint8Array): Uint8Array {
  const prk = hmacDigest(salt, ikm);
  const expandInput = new Uint8Array(info.length + 1);
  expandInput.set(info, 0);
  expandInput[info.length] = 1;
  const okm = hmacDigest(prk, expandInput);
  prk.fill(0);
  expandInput.fill(0);
  return okm;
}

const encoder = new TextEncoder();

export const E2EE_ALGORITHM = 'xchacha20poly1305-x25519-v1' as const;
export const E2EE_KEY_BYTES = 32;
export const E2EE_NONCE_BYTES = 24;
export const E2EE_TAG_BYTES = 16;
export const E2EE_WRAP_DOMAIN = 'classrup.e2ee.wrap.v1';
export const E2EE_SEAL_DOMAIN = 'classrup.e2ee.sealed.v1';
export const SEALED_BUCKET_BYTES = 256;

export const e2eeErrors = defineErrors({
  SECURITY_AGREEMENT_KEY_UNBOUND: { status: 422, retryable: false },
  SECURITY_E2EE_DECRYPT_FAILED: { status: 422, retryable: false },
  SECURITY_E2EE_INVALID_INPUT: { status: 422, retryable: false },
});

function isAllZero(bytes: Uint8Array): boolean {
  let acc = 0;
  for (let i = 0; i < bytes.length; i++) acc |= bytes[i]!;
  return acc === 0;
}

function randomBytes(length: number): Uint8Array {
  const out = new Uint8Array(length);
  crypto.getRandomValues(out);
  return out;
}

function zeroize(...buffers: Array<Uint8Array | undefined>): void {
  for (const buf of buffers) {
    if (buf) buf.fill(0);
  }
}

/**
 * F16.S02.M01 agreementPublicKeyOf: deterministically derives a device's 32-byte X25519 public key
 * from its canonical, torsion-free Ed25519 public key via the RFC 7748 birational map.
 * Rejects non-canonical encodings, small-order points, and points with non-trivial torsion so no
 * relay-supplied or degenerate key can be substituted.
 */
export function agreementPublicKeyOf(ed25519PublicKey: Uint8Array): Result<Uint8Array, AppError> {
  if (!(ed25519PublicKey instanceof Uint8Array) || ed25519PublicKey.length !== 32) {
    return err(e2eeErrors.make('SECURITY_AGREEMENT_KEY_UNBOUND'));
  }
  try {
    const point = ed25519.Point.fromBytes(ed25519PublicKey);
    if (point.isSmallOrder() || !point.isTorsionFree()) {
      return err(e2eeErrors.make('SECURITY_AGREEMENT_KEY_UNBOUND'));
    }
    const montgomery = ed25519.utils.toMontgomery(ed25519PublicKey);
    if (montgomery.length !== 32 || isAllZero(montgomery)) {
      return err(e2eeErrors.make('SECURITY_AGREEMENT_KEY_UNBOUND'));
    }
    return ok(montgomery);
  } catch {
    return err(e2eeErrors.make('SECURITY_AGREEMENT_KEY_UNBOUND'));
  }
}

/**
 * Derives the device's 32-byte X25519 private scalar from its 32-byte Ed25519 seed (clamped SHA-512).
 */
export function agreementPrivateKeyOf(ed25519Seed: Uint8Array): Result<Uint8Array, AppError> {
  if (!(ed25519Seed instanceof Uint8Array) || ed25519Seed.length !== 32 || isAllZero(ed25519Seed)) {
    return err(e2eeErrors.make('SECURITY_E2EE_INVALID_INPUT'));
  }
  try {
    return ok(ed25519.utils.toMontgomerySecret(ed25519Seed));
  } catch {
    return err(e2eeErrors.make('SECURITY_E2EE_INVALID_INPUT'));
  }
}

/**
 * Computes an X25519 ECDH shared secret and rejects all-zero outputs (RFC 7748 §6.1).
 */
export function agreeX25519(privateScalar: Uint8Array, peerPublicKey: Uint8Array): Result<Uint8Array, AppError> {
  if (
    !(privateScalar instanceof Uint8Array) ||
    privateScalar.length !== 32 ||
    !(peerPublicKey instanceof Uint8Array) ||
    peerPublicKey.length !== 32 ||
    isAllZero(peerPublicKey)
  ) {
    return err(e2eeErrors.make('SECURITY_AGREEMENT_KEY_UNBOUND'));
  }
  try {
    const shared = x25519.getSharedSecret(privateScalar, peerPublicKey);
    if (shared.length !== 32 || isAllZero(shared)) {
      zeroize(shared);
      return err(e2eeErrors.make('SECURITY_AGREEMENT_KEY_UNBOUND'));
    }
    return ok(shared);
  } catch {
    return err(e2eeErrors.make('SECURITY_AGREEMENT_KEY_UNBOUND'));
  }
}

/**
 * Pads plaintext with a 2-byte big-endian length prefix and zero fill so ciphertext length
 * (padded + 16-byte Poly1305 tag) is a multiple of `bucketBytes` (default 256).
 */
export function padToBucket(plaintext: Uint8Array, bucketBytes = SEALED_BUCKET_BYTES, maxPlaintextBytes = 65_535): Result<Uint8Array, AppError> {
  if (bucketBytes < 32 || !Number.isInteger(bucketBytes) || plaintext.length > maxPlaintextBytes || plaintext.length > 65_535) {
    return err(e2eeErrors.make('SECURITY_E2EE_INVALID_INPUT'));
  }
  const minPadded = 2 + plaintext.length;
  const totalWithTag = Math.ceil((minPadded + E2EE_TAG_BYTES) / bucketBytes) * bucketBytes;
  const paddedLen = totalWithTag - E2EE_TAG_BYTES;
  const out = new Uint8Array(paddedLen);
  out[0] = (plaintext.length >> 8) & 0xff;
  out[1] = plaintext.length & 0xff;
  out.set(plaintext, 2);
  return ok(out);
}

export function unpadFromBucket(padded: Uint8Array): Result<Uint8Array, AppError> {
  if (padded.length < 2) return err(e2eeErrors.make('SECURITY_E2EE_DECRYPT_FAILED'));
  const len = ((padded[0]! << 8) | padded[1]!) >>> 0;
  if (2 + len > padded.length) return err(e2eeErrors.make('SECURITY_E2EE_DECRYPT_FAILED'));
  // Verify zero padding bytes in constant-time accumulation.
  let nonZero = 0;
  for (let i = 2 + len; i < padded.length; i++) nonZero |= padded[i]!;
  if (nonZero !== 0) return err(e2eeErrors.make('SECURITY_E2EE_DECRYPT_FAILED'));
  return ok(padded.slice(2, 2 + len));
}

export function aeadEncrypt(
  key: Uint8Array,
  plaintext: Uint8Array,
  aad?: Uint8Array,
  nonce?: Uint8Array,
): Result<{ readonly nonce: Uint8Array; readonly ciphertext: Uint8Array }, AppError> {
  if (key.length !== E2EE_KEY_BYTES) return err(e2eeErrors.make('SECURITY_E2EE_INVALID_INPUT'));
  const iv = nonce ?? randomBytes(E2EE_NONCE_BYTES);
  if (iv.length !== E2EE_NONCE_BYTES) return err(e2eeErrors.make('SECURITY_E2EE_INVALID_INPUT'));
  try {
    const ciphertext = xchacha20poly1305(key, iv, aad).encrypt(plaintext);
    return ok({ nonce: iv, ciphertext });
  } catch {
    return err(e2eeErrors.make('SECURITY_E2EE_INVALID_INPUT'));
  }
}

export function aeadDecrypt(
  key: Uint8Array,
  nonce: Uint8Array,
  ciphertext: Uint8Array,
  aad?: Uint8Array,
): Result<Uint8Array, AppError> {
  if (key.length !== E2EE_KEY_BYTES || nonce.length !== E2EE_NONCE_BYTES || ciphertext.length < E2EE_TAG_BYTES) {
    return err(e2eeErrors.make('SECURITY_E2EE_DECRYPT_FAILED'));
  }
  try {
    return ok(xchacha20poly1305(key, nonce, aad).decrypt(ciphertext));
  } catch {
    return err(e2eeErrors.make('SECURITY_E2EE_DECRYPT_FAILED'));
  }
}

export interface WrappedKeyMaterial {
  readonly recipientDeviceId: string;
  readonly ephemeralPub: string;
  readonly nonce: string;
  readonly wrappedKey: string;
}

/**
 * Wraps a 32-byte symmetric key K for one recipient device whose Ed25519 public key was verified
 * active in the recipient's root-signed portable identity document. Produces a 48-byte AEAD
 * ciphertext (32-byte key + 16-byte tag) bound to domain + recipientDeviceId + ephemeralPub + recipientX25519.
 */
export function wrapKeyForDevice(params: {
  readonly messageKey: Uint8Array;
  readonly recipientDeviceId: string;
  readonly recipientEd25519PublicKey: Uint8Array;
  readonly context?: string;
}): Result<WrappedKeyMaterial, AppError> {
  if (params.messageKey.length !== E2EE_KEY_BYTES || !params.recipientDeviceId) {
    return err(e2eeErrors.make('SECURITY_E2EE_INVALID_INPUT'));
  }
  const agreePub = agreementPublicKeyOf(params.recipientEd25519PublicKey);
  if (!agreePub.ok) return agreePub;

  const ephPriv = x25519.utils.randomSecretKey();
  const ephPub = x25519.getPublicKey(ephPriv);
  let shared: Uint8Array | undefined;
  let wrapKey: Uint8Array | undefined;
  try {
    const agreed = agreeX25519(ephPriv, agreePub.value);
    if (!agreed.ok) return agreed;
    shared = agreed.value;
    const info = encoder.encode(`${params.context ?? E2EE_WRAP_DOMAIN}|${params.recipientDeviceId}`);
    const salt = new Uint8Array(64);
    salt.set(ephPub, 0);
    salt.set(agreePub.value, 32);
    wrapKey = hkdf32(shared, salt, info);
    const enc = aeadEncrypt(wrapKey, params.messageKey, info);
    if (!enc.ok) return enc;
    return ok({
      recipientDeviceId: params.recipientDeviceId,
      ephemeralPub: encodeBase64url(ephPub),
      nonce: encodeBase64url(enc.value.nonce),
      wrappedKey: encodeBase64url(enc.value.ciphertext),
    });
  } finally {
    zeroize(ephPriv, shared, wrapKey);
  }
}

/**
 * Unwraps a 32-byte symmetric key K using the recipient device's Ed25519 seed (converted via
 * RFC 7748 to X25519) or pre-derived X25519 scalar + public key.
 */
export function unwrapKeyForDevice(params: {
  readonly wrapped: WrappedKeyMaterial;
  readonly recipientEd25519Seed: Uint8Array;
  readonly recipientEd25519PublicKey: Uint8Array;
  readonly context?: string;
}): Result<Uint8Array, AppError> {
  const agreePub = agreementPublicKeyOf(params.recipientEd25519PublicKey);
  if (!agreePub.ok) return agreePub;
  const agreePriv = agreementPrivateKeyOf(params.recipientEd25519Seed);
  if (!agreePriv.ok) return agreePriv;

  let shared: Uint8Array | undefined;
  let wrapKey: Uint8Array | undefined;
  try {
    const ephPub = decodeBase64url(params.wrapped.ephemeralPub, 32);
    const nonce = decodeBase64url(params.wrapped.nonce, E2EE_NONCE_BYTES);
    const wrappedBytes = decodeBase64url(params.wrapped.wrappedKey, E2EE_KEY_BYTES + E2EE_TAG_BYTES);
    if (ephPub.length !== 32 || nonce.length !== E2EE_NONCE_BYTES || wrappedBytes.length !== E2EE_KEY_BYTES + E2EE_TAG_BYTES) {
      return err(e2eeErrors.make('SECURITY_E2EE_DECRYPT_FAILED'));
    }
    const agreed = agreeX25519(agreePriv.value, ephPub);
    if (!agreed.ok) return err(e2eeErrors.make('SECURITY_E2EE_DECRYPT_FAILED'));
    shared = agreed.value;
    const info = encoder.encode(`${params.context ?? E2EE_WRAP_DOMAIN}|${params.wrapped.recipientDeviceId}`);
    const salt = new Uint8Array(64);
    salt.set(ephPub, 0);
    salt.set(agreePub.value, 32);
    wrapKey = hkdf32(shared, salt, info);
    const plain = aeadDecrypt(wrapKey, nonce, wrappedBytes, info);
    if (!plain.ok || plain.value.length !== E2EE_KEY_BYTES) {
      return err(e2eeErrors.make('SECURITY_E2EE_DECRYPT_FAILED'));
    }
    return ok(plain.value);
  } catch {
    return err(e2eeErrors.make('SECURITY_E2EE_DECRYPT_FAILED'));
  } finally {
    zeroize(agreePriv.value, shared, wrapKey);
  }
}

export interface SealedRecipientTarget {
  readonly deviceId: string;
  readonly ed25519PublicKey: Uint8Array;
}

/**
 * Seals arbitrary UTF-8/binary payload bytes into a 256-byte bucketed opaque ciphertext addressed
 * to 1..64 recipient devices (F08.S01.M01 sealed sender). Wire binary layout:
 * [version:1=1][headerLen:2 BE][headerJson (utf8: {nonce, wrappedKeys})][bodyCiphertext][zeroPad...]
 * where total byte length is an exact multiple of `bucketBytes` (default 256) and at most `maxBytes`.
 */
export function sealForDevices(params: {
  readonly payloadBytes: Uint8Array;
  readonly recipients: readonly SealedRecipientTarget[];
  readonly mailboxId: string;
  readonly bucketBytes?: number;
  readonly maxBytes?: number;
}): Result<Uint8Array, AppError> {
  const bucketBytes = params.bucketBytes ?? SEALED_BUCKET_BYTES;
  const maxBytes = params.maxBytes ?? 262_144;
  if (params.recipients.length === 0 || params.recipients.length > 64 || !params.mailboxId) {
    return err(appError('VALIDATION_FAILED'));
  }
  const wrapperKey = randomBytes(E2EE_KEY_BYTES);
  try {
    const wrappedKeys: WrappedKeyMaterial[] = [];
    for (const r of params.recipients) {
      const wrapped = wrapKeyForDevice({
        messageKey: wrapperKey,
        recipientDeviceId: r.deviceId,
        recipientEd25519PublicKey: r.ed25519PublicKey,
        context: `${E2EE_SEAL_DOMAIN}|${params.mailboxId}`,
      });
      if (!wrapped.ok) return wrapped;
      wrappedKeys.push(wrapped.value);
    }
    const aad = encoder.encode(`${E2EE_SEAL_DOMAIN}|${params.mailboxId}`);
    const bodyLen = new Uint8Array(4 + params.payloadBytes.length);
    const dv = new DataView(bodyLen.buffer);
    dv.setUint32(0, params.payloadBytes.length, false);
    bodyLen.set(params.payloadBytes, 4);

    const enc = aeadEncrypt(wrapperKey, bodyLen, aad);
    if (!enc.ok) return enc;

    const headerBytes = encoder.encode(JSON.stringify({ n: encodeBase64url(enc.value.nonce), k: wrappedKeys }));
    if (headerBytes.length > 65_535) return err(appError('PAYLOAD_TOO_LARGE'));

    const minTotal = 1 + 2 + headerBytes.length + 4 + enc.value.ciphertext.length;
    const total = Math.ceil(minTotal / bucketBytes) * bucketBytes;
    if (total > maxBytes) return err(appError('PAYLOAD_TOO_LARGE'));

    const out = new Uint8Array(total);
    out[0] = 1;
    out[1] = (headerBytes.length >> 8) & 0xff;
    out[2] = headerBytes.length & 0xff;
    out.set(headerBytes, 3);
    const ctOffset = 3 + headerBytes.length;
    const outDv = new DataView(out.buffer);
    outDv.setUint32(ctOffset, enc.value.ciphertext.length, false);
    out.set(enc.value.ciphertext, ctOffset + 4);
    return ok(out);
  } finally {
    zeroize(wrapperKey);
  }
}

export function unsealForDevice(params: {
  readonly sealedBytes: Uint8Array;
  readonly mailboxId: string;
  readonly recipientDeviceId: string;
  readonly recipientEd25519Seed: Uint8Array;
  readonly recipientEd25519PublicKey: Uint8Array;
}): Result<Uint8Array, AppError> {
  const bytes = params.sealedBytes;
  if (bytes.length < 7 || bytes[0] !== 1) return err(e2eeErrors.make('SECURITY_E2EE_DECRYPT_FAILED'));
  const headerLen = ((bytes[1]! << 8) | bytes[2]!) >>> 0;
  if (3 + headerLen + 4 > bytes.length) return err(e2eeErrors.make('SECURITY_E2EE_DECRYPT_FAILED'));

  let header: { n?: unknown; k?: unknown };
  try {
    header = JSON.parse(new TextDecoder().decode(bytes.subarray(3, 3 + headerLen))) as { n?: unknown; k?: unknown };
  } catch {
    return err(e2eeErrors.make('SECURITY_E2EE_DECRYPT_FAILED'));
  }
  if (typeof header.n !== 'string' || !Array.isArray(header.k)) {
    return err(e2eeErrors.make('SECURITY_E2EE_DECRYPT_FAILED'));
  }
  const entry = (header.k as WrappedKeyMaterial[]).find(
    (item) => item && typeof item.recipientDeviceId === 'string' && item.recipientDeviceId === params.recipientDeviceId,
  );
  if (!entry) return err(e2eeErrors.make('SECURITY_E2EE_DECRYPT_FAILED'));

  const ctOffset = 3 + headerLen;
  const ctLen = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(ctOffset, false);
  if (ctLen < E2EE_TAG_BYTES + 4 || ctOffset + 4 + ctLen > bytes.length) {
    return err(e2eeErrors.make('SECURITY_E2EE_DECRYPT_FAILED'));
  }

  let wrapperKey: Uint8Array | undefined;
  try {
    const unwrapped = unwrapKeyForDevice({
      wrapped: entry,
      recipientEd25519Seed: params.recipientEd25519Seed,
      recipientEd25519PublicKey: params.recipientEd25519PublicKey,
      context: `${E2EE_SEAL_DOMAIN}|${params.mailboxId}`,
    });
    if (!unwrapped.ok) return unwrapped;
    wrapperKey = unwrapped.value;
    const nonce = decodeBase64url(header.n, E2EE_NONCE_BYTES);
    const aad = encoder.encode(`${E2EE_SEAL_DOMAIN}|${params.mailboxId}`);
    const body = aeadDecrypt(wrapperKey, nonce, bytes.subarray(ctOffset + 4, ctOffset + 4 + ctLen), aad);
    if (!body.ok || body.value.length < 4) return err(e2eeErrors.make('SECURITY_E2EE_DECRYPT_FAILED'));
    const plainLen = new DataView(body.value.buffer, body.value.byteOffset, body.value.byteLength).getUint32(0, false);
    if (4 + plainLen !== body.value.length) return err(e2eeErrors.make('SECURITY_E2EE_DECRYPT_FAILED'));
    return ok(body.value.slice(4));
  } catch {
    return err(e2eeErrors.make('SECURITY_E2EE_DECRYPT_FAILED'));
  } finally {
    zeroize(wrapperKey);
  }
}

export function generateE2eeKey(): Uint8Array {
  return randomBytes(E2EE_KEY_BYTES);
}
