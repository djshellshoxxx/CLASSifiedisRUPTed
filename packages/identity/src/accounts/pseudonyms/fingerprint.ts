// F07.S01.M01 deterministic key and DID fingerprint: 16 base58btc chars of SHA-256(raw 32-byte pubkey)
// plus 8-word spoken form over the first 88 bits (8 * 11 bits) of the same digest.
// The multicodec prefix of did:key (0xed01) never enters the digest.
import { decodeBase64url, publicKeyFromDid, sha256 } from '@classrup/security';

const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
export const FINGERPRINT_LENGTH = 16;
export const SPOKEN_WORD_COUNT = 8;
export const WORDLIST_SIZE = 2048;

const PREFIXES = [
  'ab', 'ac', 'al', 'am', 'an', 'ar', 'as', 'av',
  'ba', 'be', 'bi', 'bo', 'ca', 'ce', 'ci', 'co',
  'da', 'de', 'di', 'do', 'el', 'em', 'en', 'er',
  'fa', 'fe', 'fi', 'fo', 'ga', 'ge', 'gi', 'go',
] as const;

const STEMS = [
  'band', 'bark', 'bell', 'bend', 'bird', 'blue', 'boat', 'bolt',
  'bond', 'book', 'born', 'camp', 'card', 'cart', 'cast', 'cave',
  'clay', 'clip', 'coat', 'cold', 'cone', 'cord', 'core', 'cove',
  'dale', 'dawn', 'deer', 'dock', 'dome', 'dove', 'drum', 'dusk',
  'fern', 'film', 'fire', 'flag', 'flax', 'fold', 'folk', 'ford',
  'fork', 'form', 'fort', 'frog', 'gale', 'gate', 'gift', 'glen',
  'glow', 'gold', 'grid', 'gulf', 'harp', 'hawk', 'helm', 'herb',
  'hill', 'hive', 'home', 'horn', 'jade', 'kelp', 'kite', 'knot',
] as const;

function buildWordlist(): readonly string[] {
  const words: string[] = [];
  for (let p = 0; p < PREFIXES.length; p++) {
    for (let s = 0; s < STEMS.length; s++) {
      words.push(p === 0 && s === 0 ? 'abandon' : `${PREFIXES[p]}${STEMS[s]}`);
    }
  }
  return Object.freeze(words);
}

/** Deterministic 2048-word (11-bit) lowercase ASCII vocabulary shared by spoken fingerprints and recovery phrases. */
export const WORDLIST_2048: readonly string[] = buildWordlist();

const WORD_TO_INDEX: ReadonlyMap<string, number> = new Map(
  WORDLIST_2048.map((word, index) => [word, index]),
);

export function wordlistIndexOf(word: string): number | undefined {
  return WORD_TO_INDEX.get(word);
}

function encodeBase58Btc(bytes: Uint8Array): string {
  let leadingZeros = 0;
  while (leadingZeros < bytes.length && bytes[leadingZeros] === 0) {
    leadingZeros++;
  }
  let n = 0n;
  for (let i = 0; i < bytes.length; i++) {
    n = n * 256n + BigInt(bytes[i]!);
  }
  let encoded = '';
  while (n > 0n) {
    encoded = (BASE58_ALPHABET[Number(n % 58n)] ?? '') + encoded;
    n /= 58n;
  }
  return '1'.repeat(leadingZeros) + encoded;
}

/** Extracts raw 32-byte Ed25519 public key from raw bytes, base64url (43 chars), or did:key (stripping multicodec 0xed01). */
export function rawPublicKeyBytes(publicKey: Uint8Array | string): Uint8Array {
  if (publicKey instanceof Uint8Array) {
    if (publicKey.length !== 32) {
      throw new Error('Ed25519 public key must be 32 bytes');
    }
    return publicKey;
  }
  if (typeof publicKey !== 'string') {
    throw new TypeError('Public key must be a Uint8Array, base64url string, or did:key');
  }
  if (publicKey.startsWith('did:key:')) {
    return publicKeyFromDid(publicKey);
  }
  const bytes = decodeBase64url(publicKey, 32);
  if (bytes.length !== 32) {
    throw new Error('Ed25519 public key must be 32 bytes');
  }
  return bytes;
}

/** First 16 base58btc characters of base58btc(SHA-256(raw 32-byte public key)) (~93 bits; never includes did:key prefix). */
export function fingerprintOf(publicKey: Uint8Array | string): string {
  const digest = sha256(rawPublicKeyBytes(publicKey));
  return encodeBase58Btc(digest).slice(0, FINGERPRINT_LENGTH);
}

/** Groups a 16-char base58btc fingerprint into 4 space-separated chunks of 4 characters. */
export function formatFingerprint(fingerprint: string): string {
  if (!/^[1-9A-HJ-NP-Za-km-z]{16}$/.test(fingerprint)) {
    throw new Error('Invalid fingerprint format');
  }
  return `${fingerprint.slice(0, 4)} ${fingerprint.slice(4, 8)} ${fingerprint.slice(8, 12)} ${fingerprint.slice(12, 16)}`;
}

export type SpokenFingerprint = readonly [string, string, string, string, string, string, string, string];

/** 8-word spoken form derived from the first 88 bits (11 bytes) of SHA-256(raw 32-byte public key). */
export function spokenFingerprintOf(publicKey: Uint8Array | string): SpokenFingerprint {
  const digest = sha256(rawPublicKeyBytes(publicKey));
  let bits = 0n;
  for (let i = 0; i < 11; i++) {
    bits = (bits << 8n) | BigInt(digest[i]!);
  }
  const words: string[] = [];
  for (let i = 0; i < SPOKEN_WORD_COUNT; i++) {
    const shift = BigInt(77 - i * 11);
    const idx = Number((bits >> shift) & 0x7ffn);
    words.push(WORDLIST_2048[idx]!);
  }
  return Object.freeze(words) as unknown as SpokenFingerprint;
}

/** Decodes an 8-word spoken fingerprint back into its exact 88-bit (11-byte) prefix of SHA-256(raw public key). */
export function decodeSpokenFingerprint(words: readonly string[]): Uint8Array {
  if (words.length !== SPOKEN_WORD_COUNT) {
    throw new Error('Spoken fingerprint must contain exactly 8 words');
  }
  let bits = 0n;
  for (let i = 0; i < SPOKEN_WORD_COUNT; i++) {
    const idx = WORD_TO_INDEX.get(words[i]!.trim().toLowerCase());
    if (idx === undefined) {
      throw new Error('Unknown spoken fingerprint word');
    }
    bits = (bits << 11n) | BigInt(idx);
  }
  const out = new Uint8Array(11);
  for (let i = 10; i >= 0; i--) {
    out[i] = Number(bits & 0xffn);
    bits >>= 8n;
  }
  return out;
}

export interface FingerprintDetails {
  readonly raw: string;
  readonly grouped: string;
  readonly words: SpokenFingerprint;
  readonly spoken: string;
}

export function fingerprintDetails(publicKey: Uint8Array | string): FingerprintDetails {
  const raw = fingerprintOf(publicKey);
  const words = spokenFingerprintOf(publicKey);
  return Object.freeze({
    raw,
    grouped: formatFingerprint(raw),
    words,
    spoken: words.join(' '),
  });
}
