// F07.S01.M03 24-word recovery secret (256-bit entropy + 8-bit SHA-256 checksum) and scrypt/XChaCha20-Poly1305 kit crypto.
import { err, ok, type AppError, type Result } from '@classrup/kernel';
import {
  decodeBase64url,
  ed25519GetPublicKey,
  encodeBase64url,
  sha256,
} from '@classrup/security';
import { scryptAsync } from '@noble/hashes/scrypt.js';
import { xchacha20poly1305 } from '@noble/ciphers/chacha.js';
import { WORDLIST_2048, wordlistIndexOf } from '../pseudonyms/index.ts';
import {
  NONCE_BYTES,
  REQUIRED_SCRYPT_N,
  REQUIRED_SCRYPT_P,
  REQUIRED_SCRYPT_R,
  SALT_BYTES,
  computeKitCoreChecksum,
  recoveryErrors,
  validateRecoveryKitCore,
  type RecoveryKitCore,
} from './index.ts';

export const RECOVERY_WORD_COUNT = 24;
const RECOVERY_AEAD_DOMAIN = new TextEncoder().encode(
  'classrup.identity.recovery_kit/v1;scrypt=131072,8,1;xchacha20poly1305',
);
const encoder = new TextEncoder();

/** Normalizes either a 24-word array or a pasted whitespace-separated phrase into lowercase words. */
export function parseRecoveryWordsInput(input: readonly string[] | string): readonly string[] {
  if (typeof input === 'string') {
    return input.trim().toLowerCase().split(/\s+/).filter(Boolean);
  }
  return input.map(w => w.trim().toLowerCase());
}

/** Encodes 32 bytes (256 bits) of entropy + 8-bit SHA-256 checksum into 24 words (264 bits = 24 * 11 bits). */
export function generateRecoveryWords(entropy?: Uint8Array): readonly string[] {
  const bytes = entropy ? new Uint8Array(entropy) : crypto.getRandomValues(new Uint8Array(32));
  if (bytes.length !== 32) {
    throw new Error('Recovery entropy must be exactly 32 bytes');
  }
  const checksumByte = sha256(bytes)[0]!;
  let bits = 0n;
  for (let i = 0; i < 32; i++) {
    bits = (bits << 8n) | BigInt(bytes[i]!);
  }
  bits = (bits << 8n) | BigInt(checksumByte);

  const words: string[] = [];
  for (let i = 0; i < RECOVERY_WORD_COUNT; i++) {
    const shift = BigInt((RECOVERY_WORD_COUNT - 1 - i) * 11);
    const idx = Number((bits >> shift) & 0x7ffn);
    words.push(WORDLIST_2048[idx]!);
  }
  return Object.freeze(words);
}

/**
 * V03: Validates that input is 24 valid words from the 2048-word list and that the 8-bit SHA-256 checksum matches.
 * Runs BEFORE scrypt and never reveals which word was wrong.
 */
export function validateRecoveryWords(input: readonly string[] | string): Result<Uint8Array, AppError> {
  const words = parseRecoveryWordsInput(input);
  if (words.length !== RECOVERY_WORD_COUNT) {
    return err(recoveryErrors.make('IDENTITY_KIT_WORDS_INVALID'));
  }
  let bits = 0n;
  for (let i = 0; i < RECOVERY_WORD_COUNT; i++) {
    const idx = wordlistIndexOf(words[i]!);
    if (idx === undefined) {
      return err(recoveryErrors.make('IDENTITY_KIT_WORDS_INVALID'));
    }
    bits = (bits << 11n) | BigInt(idx);
  }
  const expectedChecksum = Number(bits & 0xffn);
  let entropyBits = bits >> 8n;
  const entropy = new Uint8Array(32);
  for (let i = 31; i >= 0; i--) {
    entropy[i] = Number(entropyBits & 0xffn);
    entropyBits >>= 8n;
  }
  const actualChecksum = sha256(entropy)[0]!;
  if (actualChecksum !== expectedChecksum) {
    entropy.fill(0);
    return err(recoveryErrors.make('IDENTITY_KIT_WORDS_INVALID'));
  }
  return ok(entropy);
}

/** Derives 64 bytes with scrypt(N=131072, r=8, p=1): bytes 0..32 = encryption key, bytes 32..64 = Ed25519 verifier seed. */
export async function deriveRecoveryKeyMaterial(
  wordsInput: readonly string[] | string,
  salt: Uint8Array,
): Promise<Result<{ readonly encryptionKey: Uint8Array; readonly verifierPublicKey: string }, AppError>> {
  if (salt.length !== SALT_BYTES) {
    return err(recoveryErrors.make('IDENTITY_KIT_PARAMS_INVALID'));
  }
  const validated = validateRecoveryWords(wordsInput);
  if (!validated.ok) return validated;
  const normalizedPhrase = parseRecoveryWordsInput(wordsInput).join(' ');
  const password = encoder.encode(normalizedPhrase);
  validated.value.fill(0);
  try {
    const derived = await scryptAsync(password, salt, {
      N: REQUIRED_SCRYPT_N,
      r: REQUIRED_SCRYPT_R,
      p: REQUIRED_SCRYPT_P,
      dkLen: 64,
      maxmem: 256 * 1024 * 1024,
    });
    const encryptionKey = derived.slice(0, 32);
    const verifierSeed = derived.slice(32, 64);
    try {
      const verifierPublicKey = encodeBase64url(ed25519GetPublicKey(verifierSeed));
      return ok({ encryptionKey, verifierPublicKey });
    } finally {
      verifierSeed.fill(0);
      derived.fill(0);
    }
  } finally {
    password.fill(0);
  }
}

/** Encrypts a 32-byte account root seed into a RecoveryKitCore + checksum using fixed ADR-0013 parameters. */
export async function createRecoveryKitCore(params: {
  readonly rootSeed: Uint8Array;
  readonly words: readonly string[] | string;
  readonly docHint: RecoveryKitCore['docHint'];
  readonly salt?: Uint8Array;
  readonly nonce?: Uint8Array;
}): Promise<Result<{ readonly core: RecoveryKitCore; readonly blobChecksum: string }, AppError>> {
  if (!(params.rootSeed instanceof Uint8Array) || params.rootSeed.length !== 32) {
    return err(recoveryErrors.make('IDENTITY_KIT_PARAMS_INVALID'));
  }
  const salt = params.salt ? new Uint8Array(params.salt) : crypto.getRandomValues(new Uint8Array(SALT_BYTES));
  const nonce = params.nonce ? new Uint8Array(params.nonce) : crypto.getRandomValues(new Uint8Array(NONCE_BYTES));
  if (salt.length !== SALT_BYTES || nonce.length !== NONCE_BYTES) {
    return err(recoveryErrors.make('IDENTITY_KIT_PARAMS_INVALID'));
  }
  const mat = await deriveRecoveryKeyMaterial(params.words, salt);
  if (!mat.ok) return mat;
  try {
    const ciphertext = xchacha20poly1305(mat.value.encryptionKey, nonce, RECOVERY_AEAD_DOMAIN).encrypt(params.rootSeed);
    const core: RecoveryKitCore = Object.freeze({
      kdf: Object.freeze({
        name: 'scrypt',
        N: REQUIRED_SCRYPT_N,
        r: REQUIRED_SCRYPT_R,
        p: REQUIRED_SCRYPT_P,
        saltB64: encodeBase64url(salt),
      }),
      cipher: Object.freeze({
        name: 'xchacha20poly1305',
        nonceB64: encodeBase64url(nonce),
      }),
      encryptedAccountKey: encodeBase64url(ciphertext),
      verifierPublicKey: mat.value.verifierPublicKey,
      docHint: Object.freeze({ ...params.docHint, relays: Object.freeze([...params.docHint.relays]) }),
    });
    const blobChecksum = computeKitCoreChecksum(core);
    return ok({ core, blobChecksum });
  } finally {
    mat.value.encryptionKey.fill(0);
  }
}

/** Validates words (V03), KDF/cipher/checksum (V01/V04), verifier match, and decrypts the 32-byte account root seed. */
export async function decryptRecoveryKitCore(
  coreInput: unknown,
  expectedChecksumHex: string,
  wordsInput: readonly string[] | string,
): Promise<Result<Uint8Array, AppError>> {
  // Check 24-word checksum BEFORE spending scrypt time (V03)
  const wordsOk = validateRecoveryWords(wordsInput);
  if (!wordsOk.ok) return wordsOk;
  wordsOk.value.fill(0);

  const validCore = validateRecoveryKitCore(coreInput, expectedChecksumHex);
  if (!validCore.ok) return validCore;
  const core = validCore.value;

  const salt = decodeBase64url(core.kdf.saltB64, SALT_BYTES);
  const nonce = decodeBase64url(core.cipher.nonceB64, NONCE_BYTES);
  let ciphertext: Uint8Array;
  try {
    ciphertext = decodeBase64url(core.encryptedAccountKey, 64);
    if (ciphertext.length !== 48) {
      return err(recoveryErrors.make('IDENTITY_KIT_CORRUPT'));
    }
  } catch {
    return err(recoveryErrors.make('IDENTITY_KIT_CORRUPT'));
  }

  const mat = await deriveRecoveryKeyMaterial(wordsInput, salt);
  if (!mat.ok) return mat;
  try {
    if (mat.value.verifierPublicKey !== core.verifierPublicKey) {
      return err(recoveryErrors.make('IDENTITY_KIT_CORRUPT'));
    }
    const plaintext = xchacha20poly1305(mat.value.encryptionKey, nonce, RECOVERY_AEAD_DOMAIN).decrypt(ciphertext);
    if (plaintext.length !== 32) {
      plaintext.fill(0);
      return err(recoveryErrors.make('IDENTITY_KIT_CORRUPT'));
    }
    return ok(plaintext);
  } catch {
    return err(recoveryErrors.make('IDENTITY_KIT_CORRUPT'));
  } finally {
    mat.value.encryptionKey.fill(0);
  }
}
