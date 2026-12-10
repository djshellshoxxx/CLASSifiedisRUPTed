// Single canonical source of RFC 8785 JCS, strict JSON parsing, SHA-256, Ed25519 strict verification,
// base64url/base64, and W3C did:key encoding/decoding (isomorphic, zero node: imports).
import canonicalize from 'canonicalize';
import { ed25519 } from '@noble/curves/ed25519.js';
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
  const maxRawBytes = options.maxRawBytes ?? (maxBytes !== undefined ? Math.max(maxBytes * 8, 1024 * 1024) : 16 * 1024 * 1024);
  const rejectFloats = options.rejectFloats ?? false;
  if (!Number.isSafeInteger(maxDepth) || maxDepth < 1) throw new RangeError('Invalid maxDepth');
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

const SMALL_ORDER_PUBLIC_KEY_HEXES = new Set<string>([
  '0100000000000000000000000000000000000000000000000000000000000000',
  '0100000000000000000000000000000000000000000000000000000000000080',
  'ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f',
  'ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff',
  '0000000000000000000000000000000000000000000000000000000000000000',
  '0000000000000000000000000000000000000000000000000000000000000080',
  'c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a',
  'c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac03fa',
  '26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05',
  '26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc85',
]);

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
      if (b0 >= 0xed) return false; // y >= P = 2^255 - 19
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

function passesStrictPrecheck(signature: Uint8Array, publicKey: Uint8Array): boolean {
  if (signature.length !== 64 || publicKey.length !== 32) return false;
  // Fast check on S high byte before BigInt: L has top byte 0x10; if s[63] > 0x10 immediately reject,
  // if s[63] < 0x10 s is guaranteed < L.
  const sTop = signature[63] ?? 0;
  if (sTop > 0x10) return false;
  if (sTop === 0x10) {
    const s = decodeScalarLE(signature.subarray(32, 64));
    if (s < 0n || s >= ED25519_ORDER) return false;
  }
  if (!isCanonicalPointEncoding(publicKey) || !isCanonicalPointEncoding(signature.subarray(0, 32))) {
    return false;
  }
  const p0 = publicKey[0] ?? 0;
  if (p0 === 0x00 || p0 === 0x01 || p0 === 0xec || p0 === 0xc7 || p0 === 0x26) {
    if (SMALL_ORDER_PUBLIC_KEY_HEXES.has(bytesToHexLower(publicKey))) return false;
  }
  return true;
}

type Fe15 = Float64Array;
interface ExtPt {
  X: Fe15;
  Y: Fe15;
  Z: Fe15;
  T: Fe15;
}

const ED25519_P = (1n << 255n) - 19n;
const ED25519_SQRT_L = 1n << 127n;
function modPowBig(base: bigint, exp: bigint, mod: bigint): bigint {
  let res = 1n;
  let b = base % mod;
  let e = exp;
  while (e > 0n) {
    if (e & 1n) res = (res * b) % mod;
    e >>= 1n;
    b = (b * b) % mod;
  }
  return res;
}
const ED_D_BIG = ((-121665n * modPowBig(121666n, ED25519_P - 2n, ED25519_P)) % ED25519_P + ED25519_P) % ED25519_P;
const ED_D2_BIG = (2n * ED_D_BIG) % ED25519_P;
const ED_SQRTM1_BIG = modPowBig(2n, (ED25519_P - 1n) / 4n, ED25519_P);

function feNew(): Fe15 {
  return new Float64Array(15);
}
function feFromBig(val: bigint): Fe15 {
  let v = ((val % ED25519_P) + ED25519_P) % ED25519_P;
  const h = feNew();
  for (let i = 0; i < 15; i++) {
    h[i] = Number(v & 0x1ffffn);
    v >>= 17n;
  }
  return h;
}

const FE_D = feFromBig(ED_D_BIG);
const FE_D2 = feFromBig(ED_D2_BIG);
const FE_SQRTM1 = feFromBig(ED_SQRTM1_BIG);
const FE_ONE = feFromBig(1n);

function feAdd(o: Fe15, a: Fe15, b: Fe15): void {
  o[0] = a[0]! + b[0]!; o[1] = a[1]! + b[1]!; o[2] = a[2]! + b[2]!; o[3] = a[3]! + b[3]!; o[4] = a[4]! + b[4]!;
  o[5] = a[5]! + b[5]!; o[6] = a[6]! + b[6]!; o[7] = a[7]! + b[7]!; o[8] = a[8]! + b[8]!; o[9] = a[9]! + b[9]!;
  o[10] = a[10]! + b[10]!; o[11] = a[11]! + b[11]!; o[12] = a[12]! + b[12]!; o[13] = a[13]! + b[13]!; o[14] = a[14]! + b[14]!;
}
function feSub(o: Fe15, a: Fe15, b: Fe15): void {
  o[0] = a[0]! - b[0]!; o[1] = a[1]! - b[1]!; o[2] = a[2]! - b[2]!; o[3] = a[3]! - b[3]!; o[4] = a[4]! - b[4]!;
  o[5] = a[5]! - b[5]!; o[6] = a[6]! - b[6]!; o[7] = a[7]! - b[7]!; o[8] = a[8]! - b[8]!; o[9] = a[9]! - b[9]!;
  o[10] = a[10]! - b[10]!; o[11] = a[11]! - b[11]!; o[12] = a[12]! - b[12]!; o[13] = a[13]! - b[13]!; o[14] = a[14]! - b[14]!;
}
function feNeg(o: Fe15, a: Fe15): void {
  o[0] = -a[0]!; o[1] = -a[1]!; o[2] = -a[2]!; o[3] = -a[3]!; o[4] = -a[4]!;
  o[5] = -a[5]!; o[6] = -a[6]!; o[7] = -a[7]!; o[8] = -a[8]!; o[9] = -a[9]!;
  o[10] = -a[10]!; o[11] = -a[11]!; o[12] = -a[12]!; o[13] = -a[13]!; o[14] = -a[14]!;
}
function feCopy(o: Fe15, a: Fe15): void {
  o[0] = a[0]!; o[1] = a[1]!; o[2] = a[2]!; o[3] = a[3]!; o[4] = a[4]!;
  o[5] = a[5]!; o[6] = a[6]!; o[7] = a[7]!; o[8] = a[8]!; o[9] = a[9]!;
  o[10] = a[10]!; o[11] = a[11]!; o[12] = a[12]!; o[13] = a[13]!; o[14] = a[14]!;
}

function feMul(o: Fe15, a: Fe15, b: Fe15): void {
  const a0=a[0]!,a1=a[1]!,a2=a[2]!,a3=a[3]!,a4=a[4]!,a5=a[5]!,a6=a[6]!,a7=a[7]!,a8=a[8]!,a9=a[9]!,a10=a[10]!,a11=a[11]!,a12=a[12]!,a13=a[13]!,a14=a[14]!;
  const b0=b[0]!,b1=b[1]!,b2=b[2]!,b3=b[3]!,b4=b[4]!,b5=b[5]!,b6=b[6]!,b7=b[7]!,b8=b[8]!,b9=b[9]!,b10=b[10]!,b11=b[11]!,b12=b[12]!,b13=b[13]!,b14=b[14]!;
  const r1=19*b1,r2=19*b2,r3=19*b3,r4=19*b4,r5=19*b5,r6=19*b6,r7=19*b7,r8=19*b8,r9=19*b9,r10=19*b10,r11=19*b11,r12=19*b12,r13=19*b13,r14=19*b14;
  const c0=a0*b0+a1*r14+a2*r13+a3*r12+a4*r11+a5*r10+a6*r9+a7*r8+a8*r7+a9*r6+a10*r5+a11*r4+a12*r3+a13*r2+a14*r1;
  let c1=a0*b1+a1*b0+a2*r14+a3*r13+a4*r12+a5*r11+a6*r10+a7*r9+a8*r8+a9*r7+a10*r6+a11*r5+a12*r4+a13*r3+a14*r2;
  let c2=a0*b2+a1*b1+a2*b0+a3*r14+a4*r13+a5*r12+a6*r11+a7*r10+a8*r9+a9*r8+a10*r7+a11*r6+a12*r5+a13*r4+a14*r3;
  let c3=a0*b3+a1*b2+a2*b1+a3*b0+a4*r14+a5*r13+a6*r12+a7*r11+a8*r10+a9*r9+a10*r8+a11*r7+a12*r6+a13*r5+a14*r4;
  let c4=a0*b4+a1*b3+a2*b2+a3*b1+a4*b0+a5*r14+a6*r13+a7*r12+a8*r11+a9*r10+a10*r9+a11*r8+a12*r7+a13*r6+a14*r5;
  let c5=a0*b5+a1*b4+a2*b3+a3*b2+a4*b1+a5*b0+a6*r14+a7*r13+a8*r12+a9*r11+a10*r10+a11*r9+a12*r8+a13*r7+a14*r6;
  let c6=a0*b6+a1*b5+a2*b4+a3*b3+a4*b2+a5*b1+a6*b0+a7*r14+a8*r13+a9*r12+a10*r11+a11*r10+a12*r9+a13*r8+a14*r7;
  let c7=a0*b7+a1*b6+a2*b5+a3*b4+a4*b3+a5*b2+a6*b1+a7*b0+a8*r14+a9*r13+a10*r12+a11*r11+a12*r10+a13*r9+a14*r8;
  let c8=a0*b8+a1*b7+a2*b6+a3*b5+a4*b4+a5*b3+a6*b2+a7*b1+a8*b0+a9*r14+a10*r13+a11*r12+a12*r11+a13*r10+a14*r9;
  let c9=a0*b9+a1*b8+a2*b7+a3*b6+a4*b5+a5*b4+a6*b3+a7*b2+a8*b1+a9*b0+a10*r14+a11*r13+a12*r12+a13*r11+a14*r10;
  let c10=a0*b10+a1*b9+a2*b8+a3*b7+a4*b6+a5*b5+a6*b4+a7*b3+a8*b2+a9*b1+a10*b0+a11*r14+a12*r13+a13*r12+a14*r11;
  let c11=a0*b11+a1*b10+a2*b9+a3*b8+a4*b7+a5*b6+a6*b5+a7*b4+a8*b3+a9*b2+a10*b1+a11*b0+a12*r14+a13*r13+a14*r12;
  let c12=a0*b12+a1*b11+a2*b10+a3*b9+a4*b8+a5*b7+a6*b6+a7*b5+a8*b4+a9*b3+a10*b2+a11*b1+a12*b0+a13*r14+a14*r13;
  let c13=a0*b13+a1*b12+a2*b11+a3*b10+a4*b9+a5*b8+a6*b7+a7*b6+a8*b5+a9*b4+a10*b3+a11*b2+a12*b1+a13*b0+a14*r14;
  let c14=a0*b14+a1*b13+a2*b12+a3*b11+a4*b10+a5*b9+a6*b8+a7*b7+a8*b6+a9*b5+a10*b4+a11*b3+a12*b2+a13*b1+a14*b0;
  let k: number;
  k=Math.floor((c0+65536)/131072);c1+=k;o[0]=c0-k*131072; k=Math.floor((c1+65536)/131072);c2+=k;o[1]=c1-k*131072;
  k=Math.floor((c2+65536)/131072);c3+=k;o[2]=c2-k*131072; k=Math.floor((c3+65536)/131072);c4+=k;o[3]=c3-k*131072;
  k=Math.floor((c4+65536)/131072);c5+=k;o[4]=c4-k*131072; k=Math.floor((c5+65536)/131072);c6+=k;o[5]=c5-k*131072;
  k=Math.floor((c6+65536)/131072);c7+=k;o[6]=c6-k*131072; k=Math.floor((c7+65536)/131072);c8+=k;o[7]=c7-k*131072;
  k=Math.floor((c8+65536)/131072);c9+=k;o[8]=c8-k*131072; k=Math.floor((c9+65536)/131072);c10+=k;o[9]=c9-k*131072;
  k=Math.floor((c10+65536)/131072);c11+=k;o[10]=c10-k*131072; k=Math.floor((c11+65536)/131072);c12+=k;o[11]=c11-k*131072;
  k=Math.floor((c12+65536)/131072);c13+=k;o[12]=c12-k*131072; k=Math.floor((c13+65536)/131072);c14+=k;o[13]=c13-k*131072;
  k=Math.floor((c14+65536)/131072);o[14]=c14-k*131072; o[0]+=k*19; k=Math.floor((o[0]!+65536)/131072);o[0]-=k*131072;o[1]+=k;
}
function feSq(o: Fe15, a: Fe15): void {
  const a0=a[0]!,a1=a[1]!,a2=a[2]!,a3=a[3]!,a4=a[4]!,a5=a[5]!,a6=a[6]!,a7=a[7]!,a8=a[8]!,a9=a[9]!,a10=a[10]!,a11=a[11]!,a12=a[12]!,a13=a[13]!,a14=a[14]!;
  const d0=2*a0,d1=2*a1,d2=2*a2,d3=2*a3,d4=2*a4,d5=2*a5,d6=2*a6;
  const r8=19*a8,r9=19*a9,r10=19*a10,r11=19*a11,r12=19*a12,r13=19*a13,r14=19*a14;
  const t8=2*r8,t9=2*r9,t10=2*r10,t11=2*r11,t12=2*r12,t13=2*r13,t14=2*r14;
  const c0=a0*a0+a1*t14+a2*t13+a3*t12+a4*t11+a5*t10+a6*t9+a7*t8;
  let c1=d0*a1+a2*t14+a3*t13+a4*t12+a5*t11+a6*t10+a7*t9+a8*r8;
  let c2=d0*a2+a1*a1+a3*t14+a4*t13+a5*t12+a6*t11+a7*t10+a8*t9;
  let c3=d0*a3+d1*a2+a4*t14+a5*t13+a6*t12+a7*t11+a8*t10+a9*r9;
  let c4=d0*a4+d1*a3+a2*a2+a5*t14+a6*t13+a7*t12+a8*t11+a9*t10;
  let c5=d0*a5+d1*a4+d2*a3+a6*t14+a7*t13+a8*t12+a9*t11+a10*r10;
  let c6=d0*a6+d1*a5+d2*a4+a3*a3+a7*t14+a8*t13+a9*t12+a10*t11;
  let c7=d0*a7+d1*a6+d2*a5+d3*a4+a8*t14+a9*t13+a10*t12+a11*r11;
  let c8=d0*a8+d1*a7+d2*a6+d3*a5+a4*a4+a9*t14+a10*t13+a11*t12;
  let c9=d0*a9+d1*a8+d2*a7+d3*a6+d4*a5+a10*t14+a11*t13+a12*r12;
  let c10=d0*a10+d1*a9+d2*a8+d3*a7+d4*a6+a5*a5+a11*t14+a12*t13;
  let c11=d0*a11+d1*a10+d2*a9+d3*a8+d4*a7+d5*a6+a12*t14+a13*r13;
  let c12=d0*a12+d1*a11+d2*a10+d3*a9+d4*a8+d5*a7+a6*a6+a13*t14;
  let c13=d0*a13+d1*a12+d2*a11+d3*a10+d4*a9+d5*a8+d6*a7+a14*r14;
  let c14=d0*a14+d1*a13+d2*a12+d3*a11+d4*a10+d5*a9+d6*a8+a7*a7;
  let k: number;
  k=Math.floor((c0+65536)/131072);c1+=k;o[0]=c0-k*131072; k=Math.floor((c1+65536)/131072);c2+=k;o[1]=c1-k*131072;
  k=Math.floor((c2+65536)/131072);c3+=k;o[2]=c2-k*131072; k=Math.floor((c3+65536)/131072);c4+=k;o[3]=c3-k*131072;
  k=Math.floor((c4+65536)/131072);c5+=k;o[4]=c4-k*131072; k=Math.floor((c5+65536)/131072);c6+=k;o[5]=c5-k*131072;
  k=Math.floor((c6+65536)/131072);c7+=k;o[6]=c6-k*131072; k=Math.floor((c7+65536)/131072);c8+=k;o[7]=c7-k*131072;
  k=Math.floor((c8+65536)/131072);c9+=k;o[8]=c8-k*131072; k=Math.floor((c9+65536)/131072);c10+=k;o[9]=c9-k*131072;
  k=Math.floor((c10+65536)/131072);c11+=k;o[10]=c10-k*131072; k=Math.floor((c11+65536)/131072);c12+=k;o[11]=c11-k*131072;
  k=Math.floor((c12+65536)/131072);c13+=k;o[12]=c12-k*131072; k=Math.floor((c13+65536)/131072);c14+=k;o[13]=c13-k*131072;
  k=Math.floor((c14+65536)/131072);o[14]=c14-k*131072; o[0]+=k*19; k=Math.floor((o[0]!+65536)/131072);o[0]-=k*131072;o[1]+=k;
}

const R_TMP = feNew(), CANON_OUT = feNew(), Z_CHK = feNew(), D_CHK_BUF = feNew();
function feReduceCanonical(out: Fe15, h: Fe15): void {
  let c = 0;
  for (let i = 0; i < 15; i++) R_TMP[i] = h[i]!;
  for (let pass = 0; pass < 2; pass++) {
    c = 0;
    for (let i = 0; i < 14; i++) { const v = R_TMP[i]! + c; c = Math.floor(v / 131072); R_TMP[i] = v - c * 131072; }
    const v14 = R_TMP[14]! + c; const c14 = Math.floor(v14 / 131072); R_TMP[14] = v14 - c14 * 131072;
    R_TMP[0]! += c14 * 19;
  }
  while (R_TMP[14]! < 0) {
    R_TMP[0]! -= 19; R_TMP[14]! += 131072; c = 0;
    for (let i = 0; i < 14; i++) { const v = R_TMP[i]! + c; c = Math.floor(v / 131072); R_TMP[i] = v - c * 131072; }
    R_TMP[14]! += c;
  }
  out[0] = R_TMP[0]! + 19; c = Math.floor(out[0] / 131072); out[0] -= c * 131072;
  for (let i = 1; i < 15; i++) { const v = R_TMP[i]! + c; c = Math.floor(v / 131072); out[i] = v - c * 131072; }
  if (c === 0) for (let i = 0; i < 15; i++) out[i] = R_TMP[i]!;
}
function feIsZero(h: Fe15): boolean {
  feReduceCanonical(Z_CHK, h);
  for (let i = 0; i < 15; i++) if (Z_CHK[i] !== 0) return false;
  return true;
}
function feEqual(a: Fe15, b: Fe15): boolean {
  feSub(D_CHK_BUF, a, b);
  return feIsZero(D_CHK_BUF);
}

const S_t0 = feNew(), S_t1 = feNew(), S_t2 = feNew();
function fePow22523(out: Fe15, z: Fe15): void {
  let i: number;
  feSq(S_t0, z); feSq(S_t1, S_t0); feSq(S_t1, S_t1); feMul(S_t1, z, S_t1); feMul(S_t0, S_t0, S_t1);
  feSq(S_t0, S_t0); feMul(S_t0, S_t1, S_t0);
  feSq(S_t1, S_t0); for (i = 1; i < 5; i++) feSq(S_t1, S_t1); feMul(S_t0, S_t1, S_t0);
  feSq(S_t1, S_t0); for (i = 1; i < 10; i++) feSq(S_t1, S_t1); feMul(S_t1, S_t1, S_t0);
  feSq(S_t2, S_t1); for (i = 1; i < 20; i++) feSq(S_t2, S_t2); feMul(S_t1, S_t2, S_t1);
  feSq(S_t1, S_t1); for (i = 1; i < 10; i++) feSq(S_t1, S_t1); feMul(S_t0, S_t1, S_t0);
  feSq(S_t1, S_t0); for (i = 1; i < 50; i++) feSq(S_t1, S_t1); feMul(S_t1, S_t1, S_t0);
  feSq(S_t2, S_t1); for (i = 1; i < 100; i++) feSq(S_t2, S_t2); feMul(S_t1, S_t2, S_t1);
  feSq(S_t1, S_t1); for (i = 1; i < 50; i++) feSq(S_t1, S_t1); feMul(S_t0, S_t1, S_t0);
  feSq(S_t0, S_t0); feSq(S_t0, S_t0); feMul(out, S_t0, z);
}

function bytesToFe(out: Fe15, bytes: Uint8Array): void {
  for (let i = 0; i < 15; i++) {
    const bitOff = i * 17;
    const byteIdx = bitOff >> 3;
    const shift = bitOff & 7;
    out[i] = (((bytes[byteIdx] ?? 0) | ((bytes[byteIdx + 1] ?? 0) << 8) | ((bytes[byteIdx + 2] ?? 0) << 16)) >>> shift) & 0x1ffff;
  }
}

const D_y2 = feNew(), D_u = feNew(), D_v = feNew(), D_v3 = feNew(), D_uv7 = feNew(), D_chk = feNew(), D_negU = feNew();
function decodePointStrictInto(outPt: ExtPt, bytes: Uint8Array): boolean {
  if (!isCanonicalPointEncoding(bytes)) return false;
  bytesToFe(outPt.Y, bytes);
  const signBit = ((bytes[31] ?? 0) >> 7) & 1;
  const y = outPt.Y, x = outPt.X;
  feSq(D_y2, y); feSub(D_u, D_y2, FE_ONE); feMul(D_v, D_y2, FE_D); feAdd(D_v, D_v, FE_ONE);
  feSq(D_v3, D_v); feMul(D_v3, D_v3, D_v); feSq(D_uv7, D_v3); feMul(D_uv7, D_uv7, D_v); feMul(D_uv7, D_uv7, D_u);
  fePow22523(x, D_uv7); feMul(x, x, D_u); feMul(x, x, D_v3); feSq(D_chk, x); feMul(D_chk, D_chk, D_v);
  if (!feEqual(D_chk, D_u)) {
    feNeg(D_negU, D_u);
    if (!feEqual(D_chk, D_negU)) return false;
    feMul(x, x, FE_SQRTM1);
  }
  feReduceCanonical(CANON_OUT, x);
  if (feIsZero(CANON_OUT)) {
    if (signBit === 1) return false;
    feCopy(x, CANON_OUT);
  } else if ((CANON_OUT[0]! & 1) !== signBit) {
    feNeg(x, CANON_OUT);
  } else {
    feCopy(x, CANON_OUT);
  }
  feCopy(outPt.Z, FE_ONE);
  feMul(outPt.T, x, y);
  return true;
}

const PT_A = feNew(), PT_B = feNew(), PT_C = feNew(), PT_D = feNew(), PT_E = feNew(), PT_F = feNew(), PT_G = feNew(), PT_H = feNew();
function ptNew(): ExtPt {
  return { X: feNew(), Y: feNew(), Z: feNew(), T: feNew() };
}
function ptIdInto(p: ExtPt): void {
  p.X.fill(0); feCopy(p.Y, FE_ONE); feCopy(p.Z, FE_ONE); p.T.fill(0);
}
function ptCopy(o: ExtPt, p: ExtPt): void {
  feCopy(o.X, p.X); feCopy(o.Y, p.Y); feCopy(o.Z, p.Z); feCopy(o.T, p.T);
}
function ptAdd(o: ExtPt, p: ExtPt, q: ExtPt): void {
  feSub(PT_A, p.Y, p.X); feSub(PT_B, q.Y, q.X); feMul(PT_A, PT_A, PT_B);
  feAdd(PT_B, p.Y, p.X); feAdd(PT_C, q.Y, q.X); feMul(PT_B, PT_B, PT_C);
  feMul(PT_C, p.T, FE_D2); feMul(PT_C, PT_C, q.T);
  feMul(PT_D, p.Z, q.Z); feAdd(PT_D, PT_D, PT_D);
  feSub(PT_E, PT_B, PT_A); feSub(PT_F, PT_D, PT_C); feAdd(PT_G, PT_D, PT_C); feAdd(PT_H, PT_B, PT_A);
  feMul(o.X, PT_E, PT_F); feMul(o.Y, PT_G, PT_H); feMul(o.T, PT_E, PT_H); feMul(o.Z, PT_F, PT_G);
}
function ptSub(o: ExtPt, p: ExtPt, q: ExtPt): void {
  feSub(PT_A, p.Y, p.X); feAdd(PT_B, q.Y, q.X); feMul(PT_A, PT_A, PT_B);
  feAdd(PT_B, p.Y, p.X); feSub(PT_C, q.Y, q.X); feMul(PT_B, PT_B, PT_C);
  feMul(PT_C, p.T, FE_D2); feMul(PT_C, PT_C, q.T); feNeg(PT_C, PT_C);
  feMul(PT_D, p.Z, q.Z); feAdd(PT_D, PT_D, PT_D);
  feSub(PT_E, PT_B, PT_A); feSub(PT_F, PT_D, PT_C); feAdd(PT_G, PT_D, PT_C); feAdd(PT_H, PT_B, PT_A);
  feMul(o.X, PT_E, PT_F); feMul(o.Y, PT_G, PT_H); feMul(o.T, PT_E, PT_H); feMul(o.Z, PT_F, PT_G);
}
function ptDbl(o: ExtPt, p: ExtPt): void {
  feSq(PT_A, p.X); feSq(PT_B, p.Y); feSq(PT_C, p.Z); feAdd(PT_C, PT_C, PT_C);
  feNeg(PT_D, PT_A); feAdd(PT_E, p.X, p.Y); feSq(PT_E, PT_E); feSub(PT_E, PT_E, PT_A); feSub(PT_E, PT_E, PT_B);
  feAdd(PT_G, PT_D, PT_B); feSub(PT_F, PT_G, PT_C); feSub(PT_H, PT_D, PT_B);
  feMul(o.X, PT_E, PT_F); feMul(o.Y, PT_G, PT_H); feMul(o.T, PT_E, PT_H); feMul(o.Z, PT_F, PT_G);
}
function buildOdd4(base: ExtPt): ExtPt[] {
  const arr = [ptNew(), ptNew(), ptNew(), ptNew()];
  const dbl = ptNew();
  ptCopy(arr[0]!, base);
  ptDbl(dbl, base);
  for (let i = 1; i < 4; i++) ptAdd(arr[i]!, arr[i - 1]!, dbl);
  return arr;
}

const B_AFF_X = 0x216936d3cd6e53fec0a4e231fdd6dc5c692cc7609525a7b2c9562d608f25d51an;
const B_AFF_Y = 0x6666666666666666666666666666666666666666666666666666666666666658n;
const B128_AFF_X = 0x4c27afff3c45f32c952d3984e14e29a098e685c9c2e723e5fc8047ae60b7e824n;
const B128_AFF_Y = 0x5f2c99e6526dc87d95f11eb626c29c3a90d0be1e51a4c49e5bbabd114bf5a66bn;

let bOddTable: ExtPt[] | undefined;
let b128OddTable: ExtPt[] | undefined;
function ensureVerifyTables(): { bOdd: ExtPt[]; b128Odd: ExtPt[] } {
  if (!bOddTable || !b128OddTable) {
    bOddTable = buildOdd4({
      X: feFromBig(B_AFF_X),
      Y: feFromBig(B_AFF_Y),
      Z: FE_ONE,
      T: feFromBig((B_AFF_X * B_AFF_Y) % ED25519_P),
    });
    b128OddTable = buildOdd4({
      X: feFromBig(B128_AFF_X),
      Y: feFromBig(B128_AFF_Y),
      Z: FE_ONE,
      T: feFromBig((B128_AFF_X * B128_AFF_Y) % ED25519_P),
    });
  }
  return { bOdd: bOddTable, b128Odd: b128OddTable };
}

const R_ODD = [ptNew(), ptNew(), ptNew(), ptNew()];
const R_2 = ptNew(), CHK_PT = ptNew(), ACC = ptNew();
const W0_NAF = new Int8Array(129), W1_NAF = new Int8Array(129), V1_NAF = new Int8Array(129), V2_NAF = new Int8Array(129);
const NAF_BITS = new Int8Array(130);
const MASK_128 = (1n << 128n) - 1n;
let hashBuf = new Uint8Array(1024);
const SYNC_PUB_CACHE = new Map<string, ExtPt[] | null>();
const SYNC_PUB_CACHE_LIMIT = 128;

function bigToW4Naf128(naf: Int8Array, vBig: bigint): void {
  let x = vBig;
  for (let i = 0; i < 129; i++) { NAF_BITS[i] = Number(x & 1n); x >>= 1n; }
  NAF_BITS[129] = 0;
  naf.fill(0);
  let i = 0;
  while (i < 129) {
    if (NAF_BITS[i] === 0) { i++; continue; }
    let val = NAF_BITS[i]! | (NAF_BITS[i + 1]! << 1) | (NAF_BITS[i + 2]! << 2) | (NAF_BITS[i + 3]! << 3);
    if (val >= 8) {
      val -= 16;
      let c = i + 4;
      while (c < 130 && NAF_BITS[c] === 1) { NAF_BITS[c] = 0; c++; }
      if (c < 130) NAF_BITS[c] = 1;
    }
    naf[i] = val;
    i += 4;
  }
}

function halfGcdScalar(k: bigint): [bigint, bigint] {
  if (k === 0n) return [1n, 0n];
  let r0 = ED25519_ORDER, r1 = k;
  let t0 = 0n, t1 = 1n;
  while (r1 >= ED25519_SQRT_L) {
    const q = r0 / r1;
    const nr = r0 - q * r1;
    const nt = t0 - q * t1;
    r0 = r1; r1 = nr;
    t0 = t1; t1 = nt;
  }
  return [t1, r1];
}

function getCachedAOdd(pub: Uint8Array): ExtPt[] | null {
  const key = bytesToHexLower(pub);
  const hit = SYNC_PUB_CACHE.get(key);
  if (hit !== undefined) return hit;
  const pt = ptNew();
  if (!decodePointStrictInto(pt, pub)) {
    if (SYNC_PUB_CACHE.size >= SYNC_PUB_CACHE_LIMIT) {
      const oldest = SYNC_PUB_CACHE.keys().next().value;
      if (oldest !== undefined) SYNC_PUB_CACHE.delete(oldest);
    }
    SYNC_PUB_CACHE.set(key, null);
    return null;
  }
  ptDbl(CHK_PT, pt); ptDbl(CHK_PT, CHK_PT); ptDbl(CHK_PT, CHK_PT);
  if (feIsZero(CHK_PT.X) && feEqual(CHK_PT.Y, CHK_PT.Z)) {
    if (SYNC_PUB_CACHE.size >= SYNC_PUB_CACHE_LIMIT) {
      const oldest = SYNC_PUB_CACHE.keys().next().value;
      if (oldest !== undefined) SYNC_PUB_CACHE.delete(oldest);
    }
    SYNC_PUB_CACHE.set(key, null);
    return null;
  }
  const odd = buildOdd4(pt);
  if (SYNC_PUB_CACHE.size >= SYNC_PUB_CACHE_LIMIT) {
    const oldest = SYNC_PUB_CACHE.keys().next().value;
    if (oldest !== undefined) SYNC_PUB_CACHE.delete(oldest);
  }
  SYNC_PUB_CACHE.set(key, odd);
  return odd;
}

export function ed25519VerifyStrict(signature: Uint8Array, message: Uint8Array, publicKey: Uint8Array): boolean {
  if (!(signature instanceof Uint8Array) || !(message instanceof Uint8Array) || !(publicKey instanceof Uint8Array)) {
    return false;
  }
  if (!passesStrictPrecheck(signature, publicKey)) return false;
  const aOdd = getCachedAOdd(publicKey);
  if (!aOdd) return false;
  const rBytes = signature.subarray(0, 32);
  if (!decodePointStrictInto(R_ODD[0]!, rBytes)) return false;
  ptDbl(R_2, R_ODD[0]!);
  for (let i = 1; i < 4; i++) ptAdd(R_ODD[i]!, R_ODD[i - 1]!, R_2);

  const sBig = decodeScalarLE(signature.subarray(32, 64));
  const needed = 64 + message.length;
  if (hashBuf.length < needed) hashBuf = new Uint8Array(needed);
  hashBuf.set(rBytes, 0);
  hashBuf.set(publicKey, 32);
  hashBuf.set(message, 64);
  const h = nobleSha512(hashBuf.subarray(0, needed));
  const kBig = decodeScalarLE(h) % ED25519_ORDER;

  const [v1, v2] = halfGcdScalar(kBig);
  const v1Neg = v1 < 0n;
  const absV1 = v1Neg ? -v1 : v1;
  const w = (((v1 * sBig) % ED25519_ORDER) + ED25519_ORDER) % ED25519_ORDER;

  bigToW4Naf128(W0_NAF, w & MASK_128);
  bigToW4Naf128(W1_NAF, w >> 128n);
  bigToW4Naf128(V1_NAF, absV1);
  bigToW4Naf128(V2_NAF, v2);

  const { bOdd, b128Odd } = ensureVerifyTables();
  ptIdInto(ACC);
  let started = false;
  for (let i = 128; i >= 0; i--) {
    if (started) ptDbl(ACC, ACC);
    const n0 = W0_NAF[i]!;
    if (n0 !== 0) {
      started = true;
      if (n0 > 0) ptAdd(ACC, ACC, bOdd[(n0 - 1) >> 1]!);
      else ptSub(ACC, ACC, bOdd[(-n0 - 1) >> 1]!);
    }
    const n1 = W1_NAF[i]!;
    if (n1 !== 0) {
      started = true;
      if (n1 > 0) ptAdd(ACC, ACC, b128Odd[(n1 - 1) >> 1]!);
      else ptSub(ACC, ACC, b128Odd[(-n1 - 1) >> 1]!);
    }
    const n2 = V1_NAF[i]!;
    if (n2 !== 0) {
      started = true;
      const addR = v1Neg ? n2 > 0 : n2 < 0;
      const idx = ((n2 > 0 ? n2 : -n2) - 1) >> 1;
      if (addR) ptAdd(ACC, ACC, R_ODD[idx]!);
      else ptSub(ACC, ACC, R_ODD[idx]!);
    }
    const n3 = V2_NAF[i]!;
    if (n3 !== 0) {
      started = true;
      if (n3 > 0) ptSub(ACC, ACC, aOdd[(n3 - 1) >> 1]!);
      else ptAdd(ACC, ACC, aOdd[(-n3 - 1) >> 1]!);
    }
  }
  ptDbl(ACC, ACC); ptDbl(ACC, ACC); ptDbl(ACC, ACC);
  return feIsZero(ACC.X) && feEqual(ACC.Y, ACC.Z);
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
  if (!passesStrictPrecheck(sigCopy, pubCopy)) return false;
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
