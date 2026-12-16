// Single canonical source of RFC 8785 JCS, strict JSON parsing, SHA-256, Ed25519 strict verification,
// base64url/base64, and W3C did:key encoding/decoding (isomorphic, zero node: imports).
import canonicalize from 'canonicalize';
import { ED25519_TORSION_SUBGROUP, ed25519 } from '@noble/curves/ed25519.js';
import { sha256 as nobleSha256, sha512 as nobleSha512 } from '@noble/hashes/sha2.js';

const encoder = new TextEncoder();
const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const MAX_SECRET_BYTES = 16 * 1024 * 1024;
const DEFAULT_MAX_DEPTH = 32;

export const ED25519_ORDER = 2n ** 252n + 27742317777372353535851937790883648493n;

export interface StrictJsonOptions {
  readonly maxBytes?: number;
  readonly maxDepth?: number;
  readonly maxRawBytes?: number;
  readonly rejectFloats?: boolean;
}

export interface CanonicalizeOptions {
  readonly maxBytes?: number;
  readonly maxDepth?: number;
  readonly rejectFloats?: boolean;
}

function bytesToBinaryString(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    out += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return out;
}

export function encodeBase64(bytes: Uint8Array): string {
  if (!(bytes instanceof Uint8Array)) throw new TypeError('Expected Uint8Array');
  return btoa(bytesToBinaryString(bytes));
}

export function decodeBase64(value: unknown, maxBytes = MAX_SECRET_BYTES): Uint8Array<ArrayBuffer> {
  if (typeof value !== 'string' || value.length > Math.ceil(maxBytes / 3) * 4 + 4 || value.length % 4 !== 0) {
    throw new Error('Invalid base64');
  }
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) {
    throw new Error('Invalid base64');
  }
  const bin = atob(value);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  if (bytes.length > maxBytes || encodeBase64(bytes) !== value) throw new Error('Invalid base64');
  return bytes;
}

export function encodeBase64url(bytes: Uint8Array): string {
  if (!(bytes instanceof Uint8Array)) throw new TypeError('Expected Uint8Array');
  return btoa(bytesToBinaryString(bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** Accept canonical unpadded base64url only, before allocation. */
export function decodeBase64url(value: unknown, maxBytes = MAX_SECRET_BYTES): Uint8Array<ArrayBuffer> {
  if (typeof value !== 'string' || value.length > Math.ceil(maxBytes * 4 / 3) || !/^[A-Za-z0-9_-]*$/.test(value)) {
    throw new Error('Invalid base64url');
  }
  const bin = atob(value.replace(/-/g, '+').replace(/_/g, '/'));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  if (bytes.length > maxBytes || encodeBase64url(bytes) !== value) throw new Error('Invalid base64url');
  return bytes;
}

/** W3C did:key, unsigned-varint multicodec ed25519-pub (0xed, 0x01), base58btc. */
export function didFromPublicKey(key: Uint8Array): string {
  if (!(key instanceof Uint8Array) || key.length !== 32) throw new Error('Ed25519 public key must have 32 bytes');
  let n = 0n;
  for (const b of new Uint8Array([0xed, 0x01, ...key])) n = n * 256n + BigInt(b);
  let text = '';
  while (n > 0n) {
    text = (BASE58_ALPHABET[Number(n % 58n)] ?? '') + text;
    n /= 58n;
  }
  return `did:key:z${text}`;
}

const DID_KEY_CACHE = new Map<string, Uint8Array>();
const DID_KEY_CACHE_LIMIT = 256;

export function publicKeyFromDid(did: string): Uint8Array<ArrayBuffer> {
  if (typeof did !== 'string' || !/^did:key:z[1-9A-HJ-NP-Za-km-z]{46,48}$/.test(did)) {
    throw new Error('Unsupported DID');
  }
  const hit = DID_KEY_CACHE.get(did);
  if (hit) return new Uint8Array(hit);
  let n = 0n;
  for (const c of did.slice(9)) n = n * 58n + BigInt(BASE58_ALPHABET.indexOf(c));
  const bytes: number[] = [];
  while (n > 0n) {
    bytes.unshift(Number(n % 256n));
    n /= 256n;
  }
  if (bytes.length !== 34 || bytes[0] !== 0xed || bytes[1] !== 1) throw new Error('Unsupported DID codec');
  const key = new Uint8Array(bytes.slice(2));
  if (didFromPublicKey(key) !== did) throw new Error('Noncanonical DID');
  if (DID_KEY_CACHE.size >= DID_KEY_CACHE_LIMIT) {
    const oldest = DID_KEY_CACHE.keys().next().value;
    if (oldest !== undefined) DID_KEY_CACHE.delete(oldest);
  }
  DID_KEY_CACHE.set(did, key);
  return new Uint8Array(key);
}

function hasLoneSurrogate(s: string): boolean {
  const maybe = s as string & { isWellFormed?: () => boolean };
  if (typeof maybe.isWellFormed === 'function') return !maybe.isWellFormed();
  return /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(s);
}

export function containsFloat(value: unknown, seen = new Set<object>()): boolean {
  if (typeof value === 'number') return !Number.isInteger(value);
  if (value === null || typeof value !== 'object') return false;
  if (seen.has(value)) return false;
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i++) {
        if (containsFloat(value[i], seen)) return true;
      }
      return false;
    }
    for (const k of Object.keys(value)) {
      if (containsFloat((value as Record<string, unknown>)[k], seen)) return true;
    }
    return false;
  } finally {
    seen.delete(value);
  }
}

function validateJsonDomain(
  value: unknown,
  maxDepth: number,
  rejectFloats: boolean,
  depth = 0,
  seen = new Set<object>(),
): void {
  if (value === null || typeof value === 'boolean') return;
  if (typeof value === 'string') {
    if (hasLoneSurrogate(value)) throw new Error('Lone surrogate is not allowed');
    return;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('Non-finite number is not allowed');
    if (rejectFloats && !Number.isInteger(value)) throw new Error('Floating-point number is not allowed');
    return;
  }
  if (typeof value !== 'object') throw new Error('Not a JSON value');
  const nextDepth = depth + 1;
  if (nextDepth > maxDepth) throw new Error('JSON depth exceeded');
  if (seen.has(value)) throw new Error('Cyclic JSON');
  if (Object.getOwnPropertySymbols(value).length > 0) throw new Error('Symbols are not allowed');
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      if (
        Object.getPrototypeOf(value) !== Array.prototype ||
        Object.getOwnPropertyNames(value).length !== value.length + 1 ||
        Object.keys(value).length !== value.length
      ) {
        throw new Error('Sparse or decorated array is not allowed');
      }
      for (let i = 0; i < value.length; i++) {
        const desc = Object.getOwnPropertyDescriptor(value, String(i));
        if (!desc || !('value' in desc) || !desc.enumerable) throw new Error('Invalid array element');
        validateJsonDomain(desc.value, maxDepth, rejectFloats, nextDepth, seen);
      }
    } else {
      const proto = Object.getPrototypeOf(value);
      if (proto !== Object.prototype && proto !== null) throw new Error('Not a plain JSON object');
      const toJsonDesc = Object.getOwnPropertyDescriptor(value, 'toJSON');
      if (toJsonDesc && typeof toJsonDesc.value === 'function') throw new Error('toJSON is not allowed');
      for (const k of Object.getOwnPropertyNames(value)) {
        if (hasLoneSurrogate(k)) throw new Error('Lone surrogate key is not allowed');
        const desc = Object.getOwnPropertyDescriptor(value, k);
        if (!desc || !('value' in desc) || !desc.enumerable) throw new Error('Accessor or non-enumerable property is not allowed');
        validateJsonDomain(desc.value, maxDepth, rejectFloats, nextDepth, seen);
      }
    }
  } finally {
    seen.delete(value);
  }
}

export function jcs(value: unknown, options: CanonicalizeOptions = {}): string {
  const maxDepth = options.maxDepth ?? DEFAULT_MAX_DEPTH;
  const rejectFloats = options.rejectFloats ?? false;
  if (!Number.isSafeInteger(maxDepth) || maxDepth < 1) throw new RangeError('Invalid maxDepth');
  if (options.maxBytes !== undefined && (!Number.isSafeInteger(options.maxBytes) || options.maxBytes < 1)) {
    throw new RangeError('Invalid maxBytes');
  }
  validateJsonDomain(value, maxDepth, rejectFloats);
  const out = canonicalize(value);
  if (typeof out !== 'string') throw new Error('Canonicalization failed');
  if (options.maxBytes !== undefined && encoder.encode(out).length > options.maxBytes) {
    throw new Error('Canonical JSON exceeds maxBytes');
  }
  return out;
}

export function canonicalizeBytes(value: unknown, options: CanonicalizeOptions = {}): Uint8Array {
  const text = jcs(value, options);
  const bytes = encoder.encode(text);
  if (options.maxBytes !== undefined && bytes.length > options.maxBytes) {
    throw new Error('Canonical JSON exceeds maxBytes');
  }
  return bytes;
}

/**
 * Strict RFC 8259 JSON parser:
 * - Rejects duplicate member names at any depth (including __proto__).
 * - Rejects lone surrogates (both unescaped and \uXXXX pairs), non-finite numbers, invalid escapes, and trailing tokens.
 * - Enforces maxDepth on container nesting and maxBytes on canonical UTF-8 length.
 */
export function parseStrictJson(text: string, options: StrictJsonOptions = {}): unknown {
  if (typeof text !== 'string') throw new TypeError('JSON input must be a string');
  const maxDepth = options.maxDepth ?? DEFAULT_MAX_DEPTH;
  const maxBytes = options.maxBytes;
  if (!Number.isSafeInteger(maxDepth) || maxDepth < 1) throw new RangeError('Invalid maxDepth');
  if (maxBytes !== undefined && (!Number.isSafeInteger(maxBytes) || maxBytes < 1)) {
    throw new RangeError('Invalid maxBytes');
  }
  if (options.maxRawBytes !== undefined && (!Number.isSafeInteger(options.maxRawBytes) || options.maxRawBytes < 1)) {
    throw new RangeError('Invalid maxRawBytes');
  }
  const maxRawBytes =
    options.maxRawBytes ?? (maxBytes !== undefined ? Math.max(maxBytes * 2, maxBytes + 4096) : 16 * 1024 * 1024);
  const rejectFloats = options.rejectFloats ?? false;
  if (text.length > maxRawBytes) throw new Error('Raw JSON input exceeds limit');

  const len = text.length;
  let pos = 0;

  const skipWs = (): void => {
    while (pos < len) {
      const c = text.charCodeAt(pos);
      if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d) pos++;
      else break;
    }
  };

  const parseHex4 = (): number => {
    if (pos + 4 > len) throw new Error('Incomplete unicode escape');
    let code = 0;
    for (let i = 0; i < 4; i++) {
      const ch = text.charCodeAt(pos++);
      let digit = -1;
      if (ch >= 0x30 && ch <= 0x39) digit = ch - 0x30;
      else if (ch >= 0x41 && ch <= 0x46) digit = ch - 0x41 + 10;
      else if (ch >= 0x61 && ch <= 0x66) digit = ch - 0x61 + 10;
      if (digit < 0) throw new Error('Invalid unicode escape');
      code = (code << 4) | digit;
    }
    return code;
  };

  const parseString = (): string => {
    if (text.charCodeAt(pos) !== 0x22) throw new Error('Expected string');
    pos++;
    let out = '';
    let chunkStart = pos;
    while (pos < len) {
      const ch = text.charCodeAt(pos++);
      if (ch === 0x22) {
        return out.length === 0 ? text.slice(chunkStart, pos - 1) : out + text.slice(chunkStart, pos - 1);
      }
      if (ch < 0x20) throw new Error('Unescaped control character in string');
      if (ch === 0x5c) {
        if (pos - 1 > chunkStart) out += text.slice(chunkStart, pos - 1);
        if (pos >= len) throw new Error('Unterminated escape');
        const esc = text.charCodeAt(pos++);
        switch (esc) {
          case 0x22: out += '"'; break;
          case 0x5c: out += '\\'; break;
          case 0x2f: out += '/'; break;
          case 0x62: out += '\b'; break;
          case 0x66: out += '\f'; break;
          case 0x6e: out += '\n'; break;
          case 0x72: out += '\r'; break;
          case 0x74: out += '\t'; break;
          case 0x75: {
            const u1 = parseHex4();
            if (u1 >= 0xd800 && u1 <= 0xdbff) {
              if (pos + 2 > len || text.charCodeAt(pos) !== 0x5c || text.charCodeAt(pos + 1) !== 0x75) {
                throw new Error('Lone high surrogate');
              }
              pos += 2;
              const u2 = parseHex4();
              if (u2 < 0xdc00 || u2 > 0xdfff) throw new Error('Invalid low surrogate');
              out += String.fromCharCode(u1, u2);
            } else if (u1 >= 0xdc00 && u1 <= 0xdfff) {
              throw new Error('Lone low surrogate');
            } else {
              out += String.fromCharCode(u1);
            }
            break;
          }
          default:
            throw new Error('Invalid string escape');
        }
        chunkStart = pos;
      } else if (ch >= 0xd800 && ch <= 0xdbff) {
        if (pos >= len) throw new Error('Lone high surrogate');
        const low = text.charCodeAt(pos++);
        if (low < 0xdc00 || low > 0xdfff) throw new Error('Lone high surrogate');
      } else if (ch >= 0xdc00 && ch <= 0xdfff) {
        throw new Error('Lone low surrogate');
      }
    }
    throw new Error('Unterminated string');
  };

  const parseNumber = (): number => {
    const start = pos;
    if (text.charCodeAt(pos) === 0x2d) pos++;
    if (pos >= len) throw new Error('Invalid number');
    const first = text.charCodeAt(pos);
    if (first === 0x30) {
      pos++;
      if (pos < len) {
        const next = text.charCodeAt(pos);
        if (next >= 0x30 && next <= 0x39) throw new Error('Leading zero in number');
      }
    } else if (first >= 0x31 && first <= 0x39) {
      while (pos < len) {
        const d = text.charCodeAt(pos);
        if (d >= 0x30 && d <= 0x39) pos++;
        else break;
      }
    } else {
      throw new Error('Invalid number');
    }
    let hasFraction = false;
    if (pos < len && text.charCodeAt(pos) === 0x2e) {
      hasFraction = true;
      pos++;
      if (pos >= len || text.charCodeAt(pos) < 0x30 || text.charCodeAt(pos) > 0x39) {
        throw new Error('Invalid fraction');
      }
      while (pos < len) {
        const d = text.charCodeAt(pos);
        if (d >= 0x30 && d <= 0x39) pos++;
        else break;
      }
    }
    if (pos < len && (text.charCodeAt(pos) === 0x65 || text.charCodeAt(pos) === 0x45)) {
      pos++;
      if (pos < len && (text.charCodeAt(pos) === 0x2b || text.charCodeAt(pos) === 0x2d)) pos++;
      if (pos >= len || text.charCodeAt(pos) < 0x30 || text.charCodeAt(pos) > 0x39) {
        throw new Error('Invalid exponent');
      }
      while (pos < len) {
        const d = text.charCodeAt(pos);
        if (d >= 0x30 && d <= 0x39) pos++;
        else break;
      }
    }
    const raw = text.slice(start, pos);
    const num = Number(raw);
    if (!Number.isFinite(num)) throw new Error('Non-finite number');
    if (rejectFloats && (hasFraction || !Number.isInteger(num))) throw new Error('Floating-point number is not allowed');
    return num;
  };

  const parseValue = (depth: number): unknown => {
    skipWs();
    if (pos >= len) throw new Error('Unexpected end of JSON');
    const ch = text.charCodeAt(pos);
    if (ch === 0x7b) {
      const nextDepth = depth + 1;
      if (nextDepth > maxDepth) throw new Error('JSON depth exceeded');
      pos++;
      skipWs();
      const obj: Record<string, unknown> = {};
      if (pos < len && text.charCodeAt(pos) === 0x7d) {
        pos++;
        return obj;
      }
      const seenKeys = new Set<string>();
      for (;;) {
        skipWs();
        const key = parseString();
        if (seenKeys.has(key)) throw new Error(`Duplicate JSON key: ${key}`);
        seenKeys.add(key);
        skipWs();
        if (pos >= len || text.charCodeAt(pos) !== 0x3a) throw new Error('Expected colon');
        pos++;
        const val = parseValue(nextDepth);
        Object.defineProperty(obj, key, { value: val, enumerable: true, writable: true, configurable: true });
        skipWs();
        if (pos >= len) throw new Error('Unterminated object');
        const sep = text.charCodeAt(pos++);
        if (sep === 0x7d) return obj;
        if (sep !== 0x2c) throw new Error('Expected comma or closing brace');
      }
    }
    if (ch === 0x5b) {
      const nextDepth = depth + 1;
      if (nextDepth > maxDepth) throw new Error('JSON depth exceeded');
      pos++;
      skipWs();
      const arr: unknown[] = [];
      if (pos < len && text.charCodeAt(pos) === 0x5d) {
        pos++;
        return arr;
      }
      for (;;) {
        arr.push(parseValue(nextDepth));
        skipWs();
        if (pos >= len) throw new Error('Unterminated array');
        const sep = text.charCodeAt(pos++);
        if (sep === 0x5d) return arr;
        if (sep !== 0x2c) throw new Error('Expected comma or closing bracket');
      }
    }
    if (ch === 0x22) return parseString();
    if (ch === 0x74 && text.startsWith('true', pos)) { pos += 4; return true; }
    if (ch === 0x66 && text.startsWith('false', pos)) { pos += 5; return false; }
    if (ch === 0x6e && text.startsWith('null', pos)) { pos += 4; return null; }
    if (ch === 0x2d || (ch >= 0x30 && ch <= 0x39)) return parseNumber();
    throw new Error('Unexpected JSON token');
  };

  const result = parseValue(0);
  skipWs();
  if (pos !== len) throw new Error('Trailing characters after JSON value');
  if (maxBytes !== undefined && (rejectFloats || text.length * 6 > maxBytes)) {
    canonicalizeBytes(result, { maxBytes, maxDepth, rejectFloats });
  }
  return result;
}

export function sha256(bytes: Uint8Array): Uint8Array {
  if (!(bytes instanceof Uint8Array)) throw new TypeError('Expected Uint8Array');
  return nobleSha256(bytes);
}

export function sha256Base64url(bytes: Uint8Array): string {
  return encodeBase64url(sha256(bytes));
}

export function ed25519GetPublicKey(privateKey: Uint8Array): Uint8Array {
  if (!(privateKey instanceof Uint8Array) || privateKey.length !== 32) {
    throw new Error('Ed25519 private key must be 32 bytes');
  }
  return ed25519.getPublicKey(privateKey);
}

export function ed25519Sign(message: Uint8Array, privateKey: Uint8Array): Uint8Array {
  if (!(message instanceof Uint8Array)) throw new TypeError('Message must be Uint8Array');
  if (!(privateKey instanceof Uint8Array) || privateKey.length !== 32) {
    throw new Error('Ed25519 private key must be 32 bytes');
  }
  return ed25519.sign(message, privateKey);
}

const SMALL_ORDER_POINT_HEXES = new Set<string>(ED25519_TORSION_SUBGROUP.map((h) => h.toLowerCase()));

function decodeScalarLE(bytes: Uint8Array): bigint {
  let s = 0n;
  for (let i = bytes.length - 1; i >= 0; i--) {
    s = (s << 8n) | BigInt(bytes[i] ?? 0);
  }
  return s;
}

function bytesToHexLower(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i] ?? 0;
    out += b.toString(16).padStart(2, '0');
  }
  return out;
}

function isCanonicalPointEncoding(bytes: Uint8Array): boolean {
  if (bytes.length !== 32) return false;
  const top = bytes[31] ?? 0;
  const yTop = top & 0x7f;
  const b0 = bytes[0] ?? 0;
  if (yTop === 0x7f) {
    let allFf = true;
    for (let i = 1; i < 31; i++) {
      if (bytes[i] !== 0xff) {
        allFf = false;
        break;
      }
    }
    if (allFf) {
      if (b0 >= 0xed) return false; // y >= p = 2^255 - 19
      if (b0 === 0xec && (top & 0x80) !== 0) return false; // x = 0 with negative sign bit
    }
  } else if (yTop === 0 && b0 === 1 && (top & 0x80) !== 0) {
    let allZero = true;
    for (let i = 1; i < 31; i++) {
      if (bytes[i] !== 0) {
        allZero = false;
        break;
      }
    }
    if (allZero) return false; // identity (0, 1) with negative sign bit
  }
  return true;
}

type NobleEdwardsPoint = ReturnType<typeof ed25519.Point.fromBytes>;

interface ValidatedPubEntry {
  readonly point: NobleEdwardsPoint;
  hits: number;
}

const VALIDATED_PUB_CACHE = new Map<string, ValidatedPubEntry | null>();
const VALIDATED_PUB_CACHE_LIMIT = 128;

/**
 * `countHit:false` is for the engine-backed async verifier: it only needs the validation verdict, never the precomputed
 * point table, so it must not push a key to the precompute threshold (hits===2) ahead of real JS-path reuse.
 */
function getValidatedPublicKeyEntry(publicKey: Uint8Array, countHit = true): ValidatedPubEntry | null {
  if (publicKey.length !== 32 || !isCanonicalPointEncoding(publicKey)) return null;
  const keyHex = bytesToHexLower(publicKey);
  const hit = VALIDATED_PUB_CACHE.get(keyHex);
  if (hit !== undefined) {
    if (hit !== null && countHit) {
      hit.hits++;
      if (hit.hits === 2) {
        hit.point.precompute(4, false);
      }
    }
    return hit;
  }

  let point: NobleEdwardsPoint;
  try {
    point = ed25519.Point.fromBytes(publicKey, false);
  } catch {
    cachePubEntry(keyHex, null);
    return null;
  }
  if (point.isSmallOrder() || !point.isTorsionFree()) {
    cachePubEntry(keyHex, null);
    return null;
  }
  const entry: ValidatedPubEntry = { point, hits: 1 };
  cachePubEntry(keyHex, entry);
  return entry;
}

function cachePubEntry(keyHex: string, entry: ValidatedPubEntry | null): void {
  if (VALIDATED_PUB_CACHE.size >= VALIDATED_PUB_CACHE_LIMIT) {
    const oldest = VALIDATED_PUB_CACHE.keys().next().value;
    if (oldest !== undefined) VALIDATED_PUB_CACHE.delete(oldest);
  }
  VALIDATED_PUB_CACHE.set(keyHex, entry);
}

let hashScratch = new Uint8Array(1024);

function hasCanonicalScalarS(signature: Uint8Array): bigint | null {
  if (signature.length !== 64) return null;
  const sTop = signature[63] ?? 0;
  if (sTop > 0x10) return null;
  const s = decodeScalarLE(signature.subarray(32, 64));
  return s >= 0n && s < ED25519_ORDER ? s : null;
}

/**
 * Strict cofactorless RFC 8032 Ed25519 verification via @noble/curves/ed25519.js:
 * - Rejects malleable S >= L and non-canonical encodings (zip215: false).
 * - Rejects small-order A, mixed-order A, and small-order/mixed-order R.
 * - Enforces exact cofactorless equation [S]B == R + [k]A matching WebCrypto OpenSSL/BoringSSL.
 */
export function ed25519VerifyStrict(signature: Uint8Array, message: Uint8Array, publicKey: Uint8Array): boolean {
  if (!(signature instanceof Uint8Array) || !(message instanceof Uint8Array) || !(publicKey instanceof Uint8Array)) {
    return false;
  }
  const s = hasCanonicalScalarS(signature);
  if (s === null) return false;

  const pubEntry = getValidatedPublicKeyEntry(publicKey);
  if (!pubEntry) return false;

  const rBytes = signature.subarray(0, 32);
  let R: NobleEdwardsPoint;
  try {
    R = ed25519.Point.fromBytes(rBytes, false);
  } catch {
    return false;
  }
  if (R.isSmallOrder()) return false;

  const needed = 64 + message.length;
  if (hashScratch.length < needed) hashScratch = new Uint8Array(needed);
  hashScratch.set(rBytes, 0);
  hashScratch.set(publicKey, 32);
  hashScratch.set(message, 64);
  const k = decodeScalarLE(nobleSha512(hashScratch.subarray(0, needed))) % ED25519_ORDER;

  const SB = ed25519.Point.BASE.multiplyUnsafe(s);
  const RkA = R.add(pubEntry.point.multiplyUnsafe(k));
  return SB.equals(RkA);
}

const VERIFY_KEY_CACHE = new WeakMap<object, Map<string, CryptoKey>>();
const VERIFY_KEY_CACHE_LIMIT = 128;

export async function ed25519VerifyStrictAsync(
  signature: Uint8Array,
  message: Uint8Array,
  publicKey: Uint8Array,
): Promise<boolean> {
  if (!(signature instanceof Uint8Array) || !(message instanceof Uint8Array) || !(publicKey instanceof Uint8Array)) {
    return false;
  }
  const sigCopy = new Uint8Array(signature);
  const msgCopy = new Uint8Array(message);
  const pubCopy = new Uint8Array(publicKey);

  if (hasCanonicalScalarS(sigCopy) === null) return false;
  const rBytes = sigCopy.subarray(0, 32);
  if (!isCanonicalPointEncoding(rBytes) || SMALL_ORDER_POINT_HEXES.has(bytesToHexLower(rBytes))) {
    return false;
  }
  if (!getValidatedPublicKeyEntry(pubCopy, false)) return false;

  const subtle = globalThis.crypto?.subtle;
  if (subtle) {
    try {
      let cache = VERIFY_KEY_CACHE.get(subtle);
      if (!cache) {
        cache = new Map<string, CryptoKey>();
        VERIFY_KEY_CACHE.set(subtle, cache);
      }
      const keyHex = bytesToHexLower(pubCopy);
      let key = cache.get(keyHex);
      if (!key) {
        key = await subtle.importKey('raw', pubCopy, { name: 'Ed25519' }, false, ['verify']);
        if (cache.size >= VERIFY_KEY_CACHE_LIMIT) {
          const oldest = cache.keys().next().value;
          if (oldest !== undefined) cache.delete(oldest);
        }
        cache.set(keyHex, key);
      }
      return await subtle.verify('Ed25519', key, sigCopy, msgCopy);
    } catch {
      // Fallback to pure JS strict RFC 8032 verifier if WebCrypto Ed25519 is unavailable.
    }
  }
  return ed25519VerifyStrict(sigCopy, msgCopy, pubCopy);
}

export const cryptoPrimitives = {
  sha256,
  sha256Base64url,
  jcs,
  canonicalizeBytes,
  parseStrictJson,
  ed25519GetPublicKey,
  ed25519Sign,
  ed25519VerifyStrict,
  ed25519VerifyStrictAsync,
};
