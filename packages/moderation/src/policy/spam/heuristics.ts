// F12.S02.M02 (PS-097) Deterministic spam heuristics: NFKC normalization, linear-time link extraction,
// 64-bit SimHash, exact-hash canonicalization, repetition analysis, and versioned scoring (spam/1.2).
import { appError, codePointLength, err, ok, type AppError, type Result } from '@classrup/kernel';
import { sha256 } from '@classrup/security';

export const RULES_VERSION = 'spam/1.2';
export const SHADOW_RULES_VERSION = 'spam/1.3';
export const MAX_TEXT_CODE_POINTS = 20_000;
export const SIMHASH_MAX_DISTANCE = 3;

export interface SpamThresholds {
  readonly duplicateWindowDays: number;
  readonly linkDensity: number;
  readonly velocityPer10Min: number;
  readonly newKeyWindowDays: number;
}

export const THRESHOLD_BOUNDS = Object.freeze({
  duplicateWindowDays: { min: 1, max: 30, def: 7 },
  linkDensity: { min: 0.05, max: 0.5, def: 0.2 },
  velocityPer10Min: { min: 3, max: 100, def: 10 },
  newKeyWindowDays: { min: 1, max: 14, def: 7 },
});

export const DEFAULT_THRESHOLDS: SpamThresholds = Object.freeze({
  duplicateWindowDays: THRESHOLD_BOUNDS.duplicateWindowDays.def,
  linkDensity: THRESHOLD_BOUNDS.linkDensity.def,
  velocityPer10Min: THRESHOLD_BOUNDS.velocityPer10Min.def,
  newKeyWindowDays: THRESHOLD_BOUNDS.newKeyWindowDays.def,
});

export function validateSpamThresholds(raw: Partial<SpamThresholds>): Result<SpamThresholds, AppError> {
  const t: SpamThresholds = {
    duplicateWindowDays: raw.duplicateWindowDays ?? DEFAULT_THRESHOLDS.duplicateWindowDays,
    linkDensity: raw.linkDensity ?? DEFAULT_THRESHOLDS.linkDensity,
    velocityPer10Min: raw.velocityPer10Min ?? DEFAULT_THRESHOLDS.velocityPer10Min,
    newKeyWindowDays: raw.newKeyWindowDays ?? DEFAULT_THRESHOLDS.newKeyWindowDays,
  };
  const issues: { path: string; code: string }[] = [];
  if (!Number.isInteger(t.duplicateWindowDays) || t.duplicateWindowDays < THRESHOLD_BOUNDS.duplicateWindowDays.min || t.duplicateWindowDays > THRESHOLD_BOUNDS.duplicateWindowDays.max) {
    issues.push({ path: 'duplicateWindowDays', code: 'OUT_OF_RANGE' });
  }
  if (typeof t.linkDensity !== 'number' || !Number.isFinite(t.linkDensity) || t.linkDensity < THRESHOLD_BOUNDS.linkDensity.min || t.linkDensity > THRESHOLD_BOUNDS.linkDensity.max) {
    issues.push({ path: 'linkDensity', code: 'OUT_OF_RANGE' });
  }
  if (!Number.isInteger(t.velocityPer10Min) || t.velocityPer10Min < THRESHOLD_BOUNDS.velocityPer10Min.min || t.velocityPer10Min > THRESHOLD_BOUNDS.velocityPer10Min.max) {
    issues.push({ path: 'velocityPer10Min', code: 'OUT_OF_RANGE' });
  }
  if (!Number.isInteger(t.newKeyWindowDays) || t.newKeyWindowDays < THRESHOLD_BOUNDS.newKeyWindowDays.min || t.newKeyWindowDays > THRESHOLD_BOUNDS.newKeyWindowDays.max) {
    issues.push({ path: 'newKeyWindowDays', code: 'OUT_OF_RANGE' });
  }
  if (issues.length > 0) return err(appError('VALIDATION_FAILED', { fields: issues }));
  return ok(Object.freeze(t));
}

/** Clamps operator-supplied thresholds into active bounds so no operator can disable all heuristics. */
export function clampSpamThresholds(raw: Partial<SpamThresholds> = {}): SpamThresholds {
  const clampInt = (v: unknown, b: { min: number; max: number; def: number }): number => {
    if (typeof v !== 'number' || Number.isNaN(v)) return b.def;
    if (!Number.isFinite(v)) return v > 0 ? b.max : b.min;
    return Math.min(b.max, Math.max(b.min, Math.round(v)));
  };
  const clampFloat = (v: unknown, b: { min: number; max: number; def: number }): number => {
    if (typeof v !== 'number' || Number.isNaN(v)) return b.def;
    if (!Number.isFinite(v)) return v > 0 ? b.max : b.min;
    return Math.round(Math.min(b.max, Math.max(b.min, v)) * 1000) / 1000;
  };
  return Object.freeze({
    duplicateWindowDays: clampInt(raw.duplicateWindowDays, THRESHOLD_BOUNDS.duplicateWindowDays),
    linkDensity: clampFloat(raw.linkDensity, THRESHOLD_BOUNDS.linkDensity),
    velocityPer10Min: clampInt(raw.velocityPer10Min, THRESHOLD_BOUNDS.velocityPer10Min),
    newKeyWindowDays: clampInt(raw.newKeyWindowDays, THRESHOLD_BOUNDS.newKeyWindowDays),
  });
}

const encoder = new TextEncoder();

const HEX_BYTES: readonly string[] = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, '0'));

function toHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i++) out += HEX_BYTES[bytes[i] ?? 0];
  return out;
}

let shaScratch = new Uint8Array(65536);

/** Synchronous SHA-256 hex digest using @classrup/security (isomorphic, zero node: imports). */
export function sha256HexSync(text: string): string {
  const maxUtf8 = text.length * 3;
  if (shaScratch.length < maxUtf8) {
    shaScratch = new Uint8Array(maxUtf8);
  }
  const { written } = encoder.encodeInto(text, shaScratch);
  return toHex(sha256(shaScratch.subarray(0, written)));
}

/** Isomorphic RFC 2104 HMAC-SHA-256 hex (64 lowercase hex chars). */
export function hmacSha256Hex(salt: string, message: string): string {
  const blockSize = 64;
  let key: Uint8Array = encoder.encode(salt);
  if (key.length > blockSize) key = sha256(key);
  const ipad = new Uint8Array(blockSize);
  const opad = new Uint8Array(blockSize);
  ipad.fill(0x36);
  opad.fill(0x5c);
  for (let i = 0; i < key.length; i++) {
    const b = key[i] ?? 0;
    ipad[i] = b ^ 0x36;
    opad[i] = b ^ 0x5c;
  }
  const msg = encoder.encode(message);
  const inner = new Uint8Array(blockSize + msg.length);
  inner.set(ipad, 0);
  inner.set(msg, blockSize);
  const innerHash = sha256(inner);
  const outer = new Uint8Array(blockSize + innerHash.length);
  outer.set(opad, 0);
  outer.set(innerHash, blockSize);
  return toHex(sha256(outer));
}

const ZERO_WIDTH_RE = /[\p{Cf}\u034F\u180E]/gu;
const CONFUSABLE_MAP: Readonly<Record<string, string>> = {
  // Cyrillic lookalikes
  '\u0430': 'a', // а
  '\u0432': 'b', // в
  '\u0441': 'c', // с
  '\u0501': 'd', // ԁ
  '\u0435': 'e', // е
  '\u0451': 'e', // ё
  '\u0454': 'e', // є
  '\u0261': 'g', // ɡ
  '\u043D': 'h', // н
  '\u0456': 'i', // і
  '\u0457': 'i', // ї
  '\u0458': 'j', // ј
  '\u043A': 'k', // к
  '\u043C': 'm', // м
  '\u043E': 'o', // о
  '\u0440': 'p', // р
  '\u0455': 's', // ѕ
  '\u0442': 't', // т
  '\u0443': 'y', // у
  '\u0445': 'x', // х
  '\u04CF': 'l', // ӏ
  // Greek lookalikes
  '\u03B1': 'a', // α
  '\u03B2': 'b', // β
  '\u03C2': 'c', // ς
  '\u03B5': 'e', // ε
  '\u03B6': 'z', // ζ
  '\u03B7': 'n', // η
  '\u03B9': 'i', // ι
  '\u03BA': 'k', // κ
  '\u03BC': 'm', // μ
  '\u03BD': 'v', // ν
  '\u03BF': 'o', // ο
  '\u03C1': 'p', // ρ
  '\u03C4': 't', // τ
  '\u03C5': 'u', // υ
  '\u03C7': 'x', // χ
  // Latin / dash lookalikes
  '\u0131': 'i', // ı
  '\u0237': 'j', // ȷ
  '\u2010': '-',
  '\u2011': '-',
  '\u2012': '-',
  '\u2013': '-',
  '\u2212': '-',
};
const CONFUSABLE_RE = /[\u0131\u0237\u0261\u03B1-\u03C7\u0430-\u04CF\u0501\u2010-\u2013\u2212]/g;
const NON_ASCII_RE = /[^\x00-\x7f]/;
const TOKEN_UNICODE_RE = /^[\p{L}\p{N}]$/u;
const bmpTokenCache = new Uint8Array(65536);

/** Strips invisible format characters (\p{Cf}, \u034F, \u180E) and folds common Cyrillic/Greek confusable homoglyphs. */
export function canonicalizeForSpam(nfkc: string): string {
  const lower = nfkc.toLowerCase();
  if (!NON_ASCII_RE.test(lower)) return lower;
  return lower.replace(ZERO_WIDTH_RE, '').replace(CONFUSABLE_RE, (ch) => CONFUSABLE_MAP[ch] ?? ch);
}

function isWellFormedText(text: string): boolean {
  const maybeFn = (text as unknown as { readonly isWellFormed?: () => boolean }).isWellFormed;
  if (typeof maybeFn === 'function') return maybeFn.call(text);
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      if (i + 1 >= text.length) return false;
      const low = text.charCodeAt(i + 1);
      if (low < 0xdc00 || low > 0xdfff) return false;
      i += 1;
    } else if (c >= 0xdc00 && c <= 0xdfff) {
      return false;
    }
  }
  return true;
}

export function normalizeTextNfkc(text: string): Result<{ readonly nfkc: string; readonly codePoints: number }, AppError> {
  if (!NON_ASCII_RE.test(text)) {
    if (text.length > MAX_TEXT_CODE_POINTS) return err(appError('PAYLOAD_TOO_LARGE'));
    return ok({ nfkc: text, codePoints: text.length });
  }
  if (!isWellFormedText(text)) {
    return err(appError('VALIDATION_FAILED', { fields: [{ path: 'text', code: 'MALFORMED_UTF8' }] }));
  }
  const nfkc = text.normalize('NFKC');
  const codePoints = codePointLength(nfkc);
  if (codePoints > MAX_TEXT_CODE_POINTS) return err(appError('PAYLOAD_TOO_LARGE'));
  return ok({ nfkc, codePoints });
}

/** Single-pass NFKC normalization + spam folding returning the ASCII flag without rescanning text. */
export function prepareTextForSpam(
  text: string,
): Result<{ readonly nfkc: string; readonly canon: string; readonly codePoints: number; readonly isAscii: boolean }, AppError> {
  if (!NON_ASCII_RE.test(text)) {
    if (text.length > MAX_TEXT_CODE_POINTS) return err(appError('PAYLOAD_TOO_LARGE'));
    return ok({ nfkc: text, canon: text.toLowerCase(), codePoints: text.length, isAscii: true });
  }
  if (!isWellFormedText(text)) {
    return err(appError('VALIDATION_FAILED', { fields: [{ path: 'text', code: 'MALFORMED_UTF8' }] }));
  }
  const nfkc = text.normalize('NFKC');
  const codePoints = codePointLength(nfkc);
  if (codePoints > MAX_TEXT_CODE_POINTS) return err(appError('PAYLOAD_TOO_LARGE'));
  const canon = canonicalizeForSpam(nfkc);
  const isAscii = canon.length === codePoints && !NON_ASCII_RE.test(canon);
  return ok({ nfkc, canon, codePoints, isAscii });
}

const NEEDS_WS_COLLAPSE_RE = /  |[\t\n\v\f\r]|[^\x00-\x7f]/;

/** Canonical whitespace/case/homoglyph form for exact duplicate detection across formatting variants. */
export function canonicalizeForHash(nfkc: string, preCanonicalized = false): string {
  const canon = preCanonicalized ? nfkc : canonicalizeForSpam(nfkc);
  const len = canon.length;
  if (len === 0) return '';
  let start = 0;
  let end = len;
  while (start < end) {
    const c = canon.charCodeAt(start);
    if (c === 32 || (c >= 9 && c <= 13)) start += 1;
    else break;
  }
  while (end > start) {
    const c = canon.charCodeAt(end - 1);
    if (c === 32 || (c >= 9 && c <= 13)) end -= 1;
    else break;
  }
  if (start === end) return '';
  const sliced = start === 0 && end === len ? canon : canon.slice(start, end);
  return NEEDS_WS_COLLAPSE_RE.test(sliced) ? sliced.trim().replace(/\s+/g, ' ') : sliced;
}

export function normalizedSha256(nfkc: string, preCanonicalized = false): string {
  return sha256HexSync(canonicalizeForHash(nfkc, preCanonicalized));
}

const ASCII_TOK = new Uint8Array(128);
for (let c = 48; c <= 57; c++) ASCII_TOK[c] = 1;
for (let c = 97; c <= 122; c++) ASCII_TOK[c] = 1;

const LINK_DELIM = new Uint8Array(128);
for (let c = 0; c <= 32; c++) LINK_DELIM[c] = 1;
LINK_DELIM[34] = 1; // "
LINK_DELIM[39] = 1; // '
LINK_DELIM[41] = 1; // )
LINK_DELIM[44] = 1; // ,
LINK_DELIM[59] = 1; // ;
LINK_DELIM[60] = 1; // <
LINK_DELIM[62] = 1; // >
LINK_DELIM[93] = 1; // ]

// SWAR lookup tables: map 4 bits into 4 unsigned 8-bit lanes of a 32-bit integer (max 255 features before flush).
const SWAR_LO = new Uint32Array(256);
const SWAR_HI = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  SWAR_LO[i] = (i & 1) | (((i >>> 1) & 1) << 8) | (((i >>> 2) & 1) << 16) | (((i >>> 3) & 1) << 24);
  SWAR_HI[i] = ((i >>> 4) & 1) | (((i >>> 5) & 1) << 8) | (((i >>> 6) & 1) << 16) | (((i >>> 7) & 1) << 24);
}

const SIMHASH_WEIGHTS = new Int32Array(64);
const COMPACT_CODES = new Uint16Array(4000);
const GRAM_TABLE_SIZE = 8192;
const GRAM_TABLE_MASK = GRAM_TABLE_SIZE - 1;
const GRAM_KEYS = new Int32Array(GRAM_TABLE_SIZE);
const GRAM_VALS = new Uint16Array(GRAM_TABLE_SIZE);
const GRAM_GEN = new Uint32Array(GRAM_TABLE_SIZE);
let gramGen = 0;

function avalanche32(h: number): number {
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  return (h ^ (h >>> 16)) >>> 0;
}

function flushSwar(
  w: Int32Array,
  l0: number, l1: number, l2: number, l3: number, l4: number, l5: number, l6: number, l7: number,
  h0: number, h1: number, h2: number, h3: number, h4: number, h5: number, h6: number, h7: number,
): void {
  w[0] = w[0]! + (l0 & 0xff); w[1] = w[1]! + ((l0 >>> 8) & 0xff); w[2] = w[2]! + ((l0 >>> 16) & 0xff); w[3] = w[3]! + ((l0 >>> 24) & 0xff);
  w[4] = w[4]! + (l1 & 0xff); w[5] = w[5]! + ((l1 >>> 8) & 0xff); w[6] = w[6]! + ((l1 >>> 16) & 0xff); w[7] = w[7]! + ((l1 >>> 24) & 0xff);
  w[8] = w[8]! + (l2 & 0xff); w[9] = w[9]! + ((l2 >>> 8) & 0xff); w[10] = w[10]! + ((l2 >>> 16) & 0xff); w[11] = w[11]! + ((l2 >>> 24) & 0xff);
  w[12] = w[12]! + (l3 & 0xff); w[13] = w[13]! + ((l3 >>> 8) & 0xff); w[14] = w[14]! + ((l3 >>> 16) & 0xff); w[15] = w[15]! + ((l3 >>> 24) & 0xff);
  w[16] = w[16]! + (l4 & 0xff); w[17] = w[17]! + ((l4 >>> 8) & 0xff); w[18] = w[18]! + ((l4 >>> 16) & 0xff); w[19] = w[19]! + ((l4 >>> 24) & 0xff);
  w[20] = w[20]! + (l5 & 0xff); w[21] = w[21]! + ((l5 >>> 8) & 0xff); w[22] = w[22]! + ((l5 >>> 16) & 0xff); w[23] = w[23]! + ((l5 >>> 24) & 0xff);
  w[24] = w[24]! + (l6 & 0xff); w[25] = w[25]! + ((l6 >>> 8) & 0xff); w[26] = w[26]! + ((l6 >>> 16) & 0xff); w[27] = w[27]! + ((l6 >>> 24) & 0xff);
  w[28] = w[28]! + (l7 & 0xff); w[29] = w[29]! + ((l7 >>> 8) & 0xff); w[30] = w[30]! + ((l7 >>> 16) & 0xff); w[31] = w[31]! + ((l7 >>> 24) & 0xff);
  w[32] = w[32]! + (h0 & 0xff); w[33] = w[33]! + ((h0 >>> 8) & 0xff); w[34] = w[34]! + ((h0 >>> 16) & 0xff); w[35] = w[35]! + ((h0 >>> 24) & 0xff);
  w[36] = w[36]! + (h1 & 0xff); w[37] = w[37]! + ((h1 >>> 8) & 0xff); w[38] = w[38]! + ((h1 >>> 16) & 0xff); w[39] = w[39]! + ((h1 >>> 24) & 0xff);
  w[40] = w[40]! + (h2 & 0xff); w[41] = w[41]! + ((h2 >>> 8) & 0xff); w[42] = w[42]! + ((h2 >>> 16) & 0xff); w[43] = w[43]! + ((h2 >>> 24) & 0xff);
  w[44] = w[44]! + (h3 & 0xff); w[45] = w[45]! + ((h3 >>> 8) & 0xff); w[46] = w[46]! + ((h3 >>> 16) & 0xff); w[47] = w[47]! + ((h3 >>> 24) & 0xff);
  w[48] = w[48]! + (h4 & 0xff); w[49] = w[49]! + ((h4 >>> 8) & 0xff); w[50] = w[50]! + ((h4 >>> 16) & 0xff); w[51] = w[51]! + ((h4 >>> 24) & 0xff);
  w[52] = w[52]! + (h5 & 0xff); w[53] = w[53]! + ((h5 >>> 8) & 0xff); w[54] = w[54]! + ((h5 >>> 16) & 0xff); w[55] = w[55]! + ((h5 >>> 24) & 0xff);
  w[56] = w[56]! + (h6 & 0xff); w[57] = w[57]! + ((h6 >>> 8) & 0xff); w[58] = w[58]! + ((h6 >>> 16) & 0xff); w[59] = w[59]! + ((h6 >>> 24) & 0xff);
  w[60] = w[60]! + (h7 & 0xff); w[61] = w[61]! + ((h7 >>> 8) & 0xff); w[62] = w[62]! + ((h7 >>> 16) & 0xff); w[63] = w[63]! + ((h7 >>> 24) & 0xff);
}

function isTokenCodePoint(cp: number): boolean {
  if (cp < 128) {
    return ASCII_TOK[cp] === 1;
  }
  if (cp < 65536) {
    const cached = bmpTokenCache[cp] ?? 0;
    if (cached !== 0) return cached === 2;
    const isTok = TOKEN_UNICODE_RE.test(String.fromCharCode(cp));
    bmpTokenCache[cp] = isTok ? 2 : 1;
    return isTok;
  }
  return TOKEN_UNICODE_RE.test(String.fromCodePoint(cp));
}

/** 64-bit SimHash computed from pre-canonicalized text; O(N) with closure-free SWAR bit-counting and ASCII fast path. */
export function computeSimhash64FromCanon(canon: string, isAscii = !NON_ASCII_RE.test(canon)): string {
  const len = canon.length;
  if (len === 0) return '0000000000000000';
  const weights = SIMHASH_WEIGHTS;
  weights.fill(0);

  let l0 = 0; let l1 = 0; let l2 = 0; let l3 = 0; let l4 = 0; let l5 = 0; let l6 = 0; let l7 = 0;
  let h0 = 0; let h1 = 0; let h2 = 0; let h3 = 0; let h4 = 0; let h5 = 0; let h6 = 0; let h7 = 0;
  let pending = 0;
  let totalAdded = 0;
  let tokenCount = 0;
  let firstTokStart = -1;
  let firstTokEnd = -1;
  const stride = len > 4000 ? Math.ceil(len / 4000) : 1;
  let i = 0;

  while (i < len) {
    let start: number;
    let end: number;
    if (isAscii) {
      while (i < len && ASCII_TOK[canon.charCodeAt(i)] !== 1) i += 1;
      if (i >= len) break;
      start = i;
      while (i < len && ASCII_TOK[canon.charCodeAt(i)] === 1) i += 1;
      end = i;
    } else {
      while (i < len) {
        const cp = canon.codePointAt(i) ?? 0;
        if (isTokenCodePoint(cp)) break;
        i += cp > 0xffff ? 2 : 1;
      }
      if (i >= len) break;
      start = i;
      while (i < len) {
        const cp = canon.codePointAt(i) ?? 0;
        if (!isTokenCodePoint(cp)) break;
        i += cp > 0xffff ? 2 : 1;
      }
      end = i;
    }
    tokenCount += 1;
    if (firstTokStart < 0) { firstTokStart = start; firstTokEnd = end; }
    if (stride === 1 || (tokenCount % stride) === 0) {
      let ha = 0x811c9dc5;
      let hb = 0x9e3779b9;
      for (let k = start; k < end; k++) {
        const ch = canon.charCodeAt(k);
        ha = Math.imul(ha ^ ch, 0x01000193);
        hb = Math.imul(hb ^ ch, 0x01000193);
      }
      let hi = avalanche32(ha);
      let lo = avalanche32(hb);
      let b = lo & 0xff; l0 += SWAR_LO[b]!; l1 += SWAR_HI[b]!;
      b = (lo >>> 8) & 0xff; l2 += SWAR_LO[b]!; l3 += SWAR_HI[b]!;
      b = (lo >>> 16) & 0xff; l4 += SWAR_LO[b]!; l5 += SWAR_HI[b]!;
      b = (lo >>> 24) & 0xff; l6 += SWAR_LO[b]!; l7 += SWAR_HI[b]!;
      b = hi & 0xff; h0 += SWAR_LO[b]!; h1 += SWAR_HI[b]!;
      b = (hi >>> 8) & 0xff; h2 += SWAR_LO[b]!; h3 += SWAR_HI[b]!;
      b = (hi >>> 16) & 0xff; h4 += SWAR_LO[b]!; h5 += SWAR_HI[b]!;
      b = (hi >>> 24) & 0xff; h6 += SWAR_LO[b]!; h7 += SWAR_HI[b]!;
      totalAdded += 1;
      pending += 1;
      if (pending === 255) {
        flushSwar(weights, l0, l1, l2, l3, l4, l5, l6, l7, h0, h1, h2, h3, h4, h5, h6, h7);
        l0 = l1 = l2 = l3 = l4 = l5 = l6 = l7 = h0 = h1 = h2 = h3 = h4 = h5 = h6 = h7 = pending = 0;
      }
      if (end - start >= 6) {
        for (let j = start; j + 2 <= end; j += stride) {
          const c0 = canon.charCodeAt(j);
          const c1 = canon.charCodeAt(j + 1);
          hi = avalanche32(Math.imul(Math.imul(0x27d4eb2d ^ c0, 0x01000193) ^ c1, 0x01000193));
          lo = avalanche32(Math.imul(Math.imul(0x165667b1 ^ c0, 0x01000193) ^ c1, 0x01000193));
          b = lo & 0xff; l0 += SWAR_LO[b]!; l1 += SWAR_HI[b]!;
          b = (lo >>> 8) & 0xff; l2 += SWAR_LO[b]!; l3 += SWAR_HI[b]!;
          b = (lo >>> 16) & 0xff; l4 += SWAR_LO[b]!; l5 += SWAR_HI[b]!;
          b = (lo >>> 24) & 0xff; l6 += SWAR_LO[b]!; l7 += SWAR_HI[b]!;
          b = hi & 0xff; h0 += SWAR_LO[b]!; h1 += SWAR_HI[b]!;
          b = (hi >>> 8) & 0xff; h2 += SWAR_LO[b]!; h3 += SWAR_HI[b]!;
          b = (hi >>> 16) & 0xff; h4 += SWAR_LO[b]!; h5 += SWAR_HI[b]!;
          b = (hi >>> 24) & 0xff; h6 += SWAR_LO[b]!; h7 += SWAR_HI[b]!;
          totalAdded += 1;
          pending += 1;
          if (pending === 255) {
            flushSwar(weights, l0, l1, l2, l3, l4, l5, l6, l7, h0, h1, h2, h3, h4, h5, h6, h7);
            l0 = l1 = l2 = l3 = l4 = l5 = l6 = l7 = h0 = h1 = h2 = h3 = h4 = h5 = h6 = h7 = pending = 0;
          }
        }
        for (let j = start; j + 3 <= end; j += stride) {
          const c0 = canon.charCodeAt(j);
          const c1 = canon.charCodeAt(j + 1);
          const c2 = canon.charCodeAt(j + 2);
          hi = avalanche32(Math.imul(Math.imul(Math.imul(0x85ebca6b ^ c0, 0x01000193) ^ c1, 0x01000193) ^ c2, 0x01000193));
          lo = avalanche32(Math.imul(Math.imul(Math.imul(0xc2b2ae35 ^ c0, 0x01000193) ^ c1, 0x01000193) ^ c2, 0x01000193));
          b = lo & 0xff; l0 += SWAR_LO[b]!; l1 += SWAR_HI[b]!;
          b = (lo >>> 8) & 0xff; l2 += SWAR_LO[b]!; l3 += SWAR_HI[b]!;
          b = (lo >>> 16) & 0xff; l4 += SWAR_LO[b]!; l5 += SWAR_HI[b]!;
          b = (lo >>> 24) & 0xff; l6 += SWAR_LO[b]!; l7 += SWAR_HI[b]!;
          b = hi & 0xff; h0 += SWAR_LO[b]!; h1 += SWAR_HI[b]!;
          b = (hi >>> 8) & 0xff; h2 += SWAR_LO[b]!; h3 += SWAR_HI[b]!;
          b = (hi >>> 16) & 0xff; h4 += SWAR_LO[b]!; h5 += SWAR_HI[b]!;
          b = (hi >>> 24) & 0xff; h6 += SWAR_LO[b]!; h7 += SWAR_HI[b]!;
          totalAdded += 1;
          pending += 1;
          if (pending === 255) {
            flushSwar(weights, l0, l1, l2, l3, l4, l5, l6, l7, h0, h1, h2, h3, h4, h5, h6, h7);
            l0 = l1 = l2 = l3 = l4 = l5 = l6 = l7 = h0 = h1 = h2 = h3 = h4 = h5 = h6 = h7 = pending = 0;
          }
        }
      }
    }
  }
  if (tokenCount === 0) return '0000000000000000';
  if (totalAdded < 6 && firstTokStart >= 0) {
    for (let j = firstTokStart; j + 2 <= firstTokEnd; j++) {
      const c0 = canon.charCodeAt(j);
      const c1 = canon.charCodeAt(j + 1);
      const hi = avalanche32(Math.imul(Math.imul(0x517cc1b7 ^ c0, 0x01000193) ^ c1, 0x01000193));
      const lo = avalanche32(Math.imul(Math.imul(0x94d049bb ^ c0, 0x01000193) ^ c1, 0x01000193));
      let b = lo & 0xff; l0 += SWAR_LO[b]!; l1 += SWAR_HI[b]!;
      b = (lo >>> 8) & 0xff; l2 += SWAR_LO[b]!; l3 += SWAR_HI[b]!;
      b = (lo >>> 16) & 0xff; l4 += SWAR_LO[b]!; l5 += SWAR_HI[b]!;
      b = (lo >>> 24) & 0xff; l6 += SWAR_LO[b]!; l7 += SWAR_HI[b]!;
      b = hi & 0xff; h0 += SWAR_LO[b]!; h1 += SWAR_HI[b]!;
      b = (hi >>> 8) & 0xff; h2 += SWAR_LO[b]!; h3 += SWAR_HI[b]!;
      b = (hi >>> 16) & 0xff; h4 += SWAR_LO[b]!; h5 += SWAR_HI[b]!;
      b = (hi >>> 24) & 0xff; h6 += SWAR_LO[b]!; h7 += SWAR_HI[b]!;
      totalAdded += 1;
      pending += 1;
      if (pending === 255) {
        flushSwar(weights, l0, l1, l2, l3, l4, l5, l6, l7, h0, h1, h2, h3, h4, h5, h6, h7);
        l0 = l1 = l2 = l3 = l4 = l5 = l6 = l7 = h0 = h1 = h2 = h3 = h4 = h5 = h6 = h7 = pending = 0;
      }
    }
  }
  if (pending > 0) {
    flushSwar(weights, l0, l1, l2, l3, l4, l5, l6, l7, h0, h1, h2, h3, h4, h5, h6, h7);
  }
  let hiOut = 0;
  let loOut = 0;
  for (let b = 0; b < 32; b++) {
    if (weights[b]! * 2 > totalAdded) loOut |= 1 << b;
    if (weights[b + 32]! * 2 > totalAdded) hiOut |= 1 << b;
  }
  return (hiOut >>> 0).toString(16).padStart(8, '0') + (loOut >>> 0).toString(16).padStart(8, '0');
}

/** 64-bit SimHash as 16 lowercase hex chars; O(N) linear time with zero token-array allocations. */
export function computeSimhash64(nfkc: string): string {
  return computeSimhash64FromCanon(canonicalizeForSpam(nfkc));
}

export function parseHex8Fast(hex: string, offset: number): number {
  let v = 0;
  for (let i = offset; i < offset + 8; i++) {
    const c = hex.charCodeAt(i);
    let d: number;
    if (c >= 48 && c <= 57) d = c - 48;
    else if (c >= 97 && c <= 102) d = c - 87;
    else if (c >= 65 && c <= 70) d = c - 55;
    else return -1;
    v = (v << 4) | d;
  }
  return v >>> 0;
}

export function parseSimhash64(hex: string): { readonly hi: number; readonly lo: number } | undefined {
  if (hex.length !== 16) return undefined;
  let hi = parseHex8Fast(hex, 0);
  let lo = parseHex8Fast(hex, 8);
  if (hi < 0 || lo < 0) {
    hi = Number.parseInt(hex.slice(0, 8), 16);
    lo = Number.parseInt(hex.slice(8, 16), 16);
    if (Number.isNaN(hi) || Number.isNaN(lo)) return undefined;
    return { hi: hi >>> 0, lo: lo >>> 0 };
  }
  return { hi, lo };
}

export function popcount32(x: number): number {
  let n = x >>> 0;
  n = n - ((n >>> 1) & 0x55555555);
  n = (n & 0x33333333) + ((n >>> 2) & 0x33333333);
  return (Math.imul((n + (n >>> 4)) & 0x0f0f0f0f, 0x01010101) >>> 24) & 0xff;
}

export function hammingDistance64Ints(hiA: number, loA: number, hiB: number, loB: number): number {
  return popcount32(hiA ^ hiB) + popcount32(loA ^ loB);
}

export function hammingDistance64(hexA: string, hexB: string): number {
  const a = parseSimhash64(hexA);
  const b = parseSimhash64(hexB);
  if (!a || !b) return 64;
  return hammingDistance64Ints(a.hi, a.lo, b.hi, b.lo);
}

function extractLinkCharCountFromCanon(canon: string, extraLinks: readonly string[], isAscii = false): number {
  let linkChars = 0;
  let seen: Set<string> | undefined;
  const len = canon.length;
  const needSeen = extraLinks.length > 0;

  let nextDot = canon.indexOf('.');
  let nextColon = canon.indexOf(':');
  let searchPos = 0;
  while (nextDot >= 0 || nextColon >= 0) {
    const hit = nextDot < 0 ? nextColon : nextColon < 0 ? nextDot : nextDot < nextColon ? nextDot : nextColon;
    let start = hit;
    if (isAscii) {
      while (start > searchPos && LINK_DELIM[canon.charCodeAt(start - 1)] !== 1) start -= 1;
    } else {
      while (start > searchPos) {
        const c = canon.charCodeAt(start - 1);
        if (c < 128 ? LINK_DELIM[c] === 1 : c === 0x3000) break;
        start -= 1;
      }
    }
    let end = hit + 1;
    if (isAscii) {
      while (end < len && LINK_DELIM[canon.charCodeAt(end)] !== 1) end += 1;
    } else {
      while (end < len) {
        const c = canon.charCodeAt(end);
        if (c < 128 ? LINK_DELIM[c] === 1 : c === 0x3000) break;
        end += 1;
      }
    }
    const token = canon.slice(start, end);
    const httpIdx = token.indexOf('http://');
    const httpsIdx = httpIdx >= 0 ? -1 : token.indexOf('https://');
    const wwwIdx = httpIdx >= 0 || httpsIdx >= 0 ? -1 : token.indexOf('www.');
    const urlStart = httpIdx >= 0 ? httpIdx : httpsIdx >= 0 ? httpsIdx : wwwIdx >= 0 ? wwwIdx : -1;
    if (urlStart >= 0) {
      const sub = urlStart === 0 ? token : token.slice(urlStart);
      linkChars += isAscii ? sub.length : codePointLength(sub);
      if (needSeen) {
        seen ??= new Set<string>();
        seen.add(sub);
      }
    } else if (isDomainLike(token)) {
      linkChars += isAscii ? token.length : codePointLength(token);
      if (needSeen) {
        seen ??= new Set<string>();
        seen.add(token);
      }
    }
    searchPos = end + 1;
    if (searchPos >= len) break;
    if (nextDot >= 0 && nextDot < searchPos) nextDot = canon.indexOf('.', searchPos);
    if (nextColon >= 0 && nextColon < searchPos) nextColon = canon.indexOf(':', searchPos);
  }

  if (extraLinks.length > 0) {
    seen ??= new Set<string>();
    for (let k = 0; k < extraLinks.length; k++) {
      const norm = canonicalizeForSpam(extraLinks[k]!.normalize('NFKC')).trim();
      if (norm.length > 0 && !seen.has(norm)) {
        seen.add(norm);
        linkChars += codePointLength(norm);
      }
    }
  }
  return linkChars;
}

/** Linear-time URL/link extractor supporting spaced, unspaced, zero-width-obfuscated, and homoglyph-obfuscated text. */
export function extractLinkCharCount(nfkc: string, extraLinks: readonly string[] = []): number {
  return extractLinkCharCountFromCanon(canonicalizeForSpam(nfkc), extraLinks);
}

function isDomainLike(lowerToken: string): boolean {
  const slash = lowerToken.indexOf('/');
  const hostEnd = slash >= 0 ? slash : lowerToken.length;
  let dot = -1;
  for (let i = hostEnd - 1; i >= 0; i--) {
    if (lowerToken.charCodeAt(i) === 46) {
      dot = i;
      break;
    }
  }
  if (dot <= 0 || dot >= hostEnd - 2) return false;
  const tldLen = hostEnd - dot - 1;
  if (tldLen < 2 || tldLen > 12) return false;
  for (let i = dot + 1; i < hostEnd; i++) {
    const code = lowerToken.charCodeAt(i);
    if (code < 97 || code > 122) return false;
  }
  for (let i = 0; i < dot; i++) {
    const code = lowerToken.charCodeAt(i);
    const valid = (code >= 97 && code <= 122) || (code >= 48 && code <= 57) || code === 45 || code === 46;
    if (!valid) return false;
  }
  return true;
}

export function computeLinkDensityFromCanon(
  canon: string,
  nfkcLen: number,
  codePoints: number,
  extraLinks: readonly string[] = [],
  isAscii = false,
): number {
  const linkChars = extractLinkCharCountFromCanon(canon, extraLinks, isAscii);
  const effectiveCp = canon.length === nfkcLen ? codePoints : codePointLength(canon);
  if (effectiveCp === 0) return linkChars > 0 ? 1 : 0;
  const density = Math.min(1, linkChars / effectiveCp);
  return Math.round(density * 100) / 100;
}

export function computeLinkDensity(nfkc: string, codePoints: number, extraLinks: readonly string[] = []): number {
  return computeLinkDensityFromCanon(canonicalizeForSpam(nfkc), nfkc.length, codePoints, extraLinks);
}

const TOK_TABLE_SIZE = 4096;
const TOK_TABLE_MASK = TOK_TABLE_SIZE - 1;
const TOK_HASH = new Int32Array(TOK_TABLE_SIZE);
const TOK_START = new Uint16Array(TOK_TABLE_SIZE);
const TOK_LEN = new Uint16Array(TOK_TABLE_SIZE);
const TOK_COUNT = new Uint16Array(TOK_TABLE_SIZE);
const TOK_GEN = new Uint32Array(TOK_TABLE_SIZE);
let tokGen = 0;

/** Linear-time repetition spam detector across spaced and unspaced scripts after confusable/zero-width folding. */
export function detectRepetitionRatioFromCanon(canon: string, isAscii = !NON_ASCII_RE.test(canon)): number {
  const slen = canon.length > 4000 ? 4000 : canon.length;
  if (isAscii) {
    tokGen = (tokGen + 1) >>> 0;
    if (tokGen === 0) {
      TOK_GEN.fill(0);
      tokGen = 1;
    }
    let tokenCount = 0;
    let maxCount = 0;
    let i = 0;
    while (i < slen) {
      while (i < slen && ASCII_TOK[canon.charCodeAt(i)] !== 1) i += 1;
      if (i >= slen) break;
      const start = i;
      let h = 0x811c9dc5;
      while (i < slen) {
        const c = canon.charCodeAt(i);
        if (ASCII_TOK[c] !== 1) break;
        h = Math.imul(h ^ c, 0x01000193);
        i += 1;
      }
      const tlen = i - start;
      tokenCount += 1;
      const hash32 = avalanche32(h);
      const key = hash32 | 0;
      let slot = hash32 & TOK_TABLE_MASK;
      let next = 1;
      for (;;) {
        if (TOK_GEN[slot] !== tokGen) {
          TOK_GEN[slot] = tokGen;
          TOK_HASH[slot] = key;
          TOK_START[slot] = start;
          TOK_LEN[slot] = tlen;
          TOK_COUNT[slot] = 1;
          break;
        }
        if (TOK_HASH[slot] === key && TOK_LEN[slot] === tlen) {
          const prevStart = TOK_START[slot]!;
          let eq = true;
          for (let k = 0; k < tlen; k++) {
            if (canon.charCodeAt(prevStart + k) !== canon.charCodeAt(start + k)) {
              eq = false;
              break;
            }
          }
          if (eq) {
            next = TOK_COUNT[slot]! + 1;
            TOK_COUNT[slot] = next;
            break;
          }
        }
        slot = (slot + 1) & TOK_TABLE_MASK;
      }
      if (next > maxCount) maxCount = next;
    }
    if (tokenCount >= 6 && maxCount >= 4 && maxCount / tokenCount >= 0.35) {
      return Math.round((maxCount / tokenCount) * 100) / 100;
    }
  } else {
    const sample = canon.length > 4000 ? canon.slice(0, 4000) : canon;
    const tokens = sample.match(/[\p{L}\p{N}]+/gu) ?? [];
    if (tokens.length >= 6) {
      const freq = new Map<string, number>();
      let maxCount = 0;
      for (let i = 0; i < tokens.length; i++) {
        const tok = tokens[i]!;
        const next = (freq.get(tok) ?? 0) + 1;
        freq.set(tok, next);
        if (next > maxCount) maxCount = next;
      }
      if (maxCount >= 4 && maxCount / tokens.length >= 0.35) {
        return Math.round((maxCount / tokens.length) * 100) / 100;
      }
    }
  }
  let clen = 0;
  let maxRun = 1;
  let run = 1;
  let prevCode = -1;
  if (isAscii) {
    for (let i = 0; i < slen; i++) {
      const c = canon.charCodeAt(i);
      if (c === 32 || (c >= 9 && c <= 13)) continue;
      COMPACT_CODES[clen++] = c;
      if (c === prevCode) {
        run += 1;
        if (run > maxRun) maxRun = run;
      } else {
        prevCode = c;
        run = 1;
      }
    }
  } else {
    const sample = canon.length > 4000 ? canon.slice(0, 4000) : canon;
    const compact = sample.replace(/\s+/g, '');
    clen = compact.length;
    for (let i = 0; i < clen; i++) {
      const c = compact.charCodeAt(i);
      COMPACT_CODES[i] = c;
      if (c === prevCode) {
        run += 1;
        if (run > maxRun) maxRun = run;
      } else {
        prevCode = c;
        run = 1;
      }
    }
  }
  if (clen >= 16) {
    if (maxRun >= 8) return Math.min(1, Math.round((maxRun / clen) * 100) / 100);
    gramGen = (gramGen + 1) >>> 0;
    if (gramGen === 0) {
      GRAM_GEN.fill(0);
      gramGen = 1;
    }
    let maxGram = 0;
    const totalGrams = Math.max(1, clen - 3);
    const step = clen > 2000 ? 2 : 1;
    for (let i = 0; i + 4 <= clen; i += step) {
      let h = Math.imul(0x811c9dc5 ^ COMPACT_CODES[i]!, 0x01000193);
      h = Math.imul(h ^ COMPACT_CODES[i + 1]!, 0x01000193);
      h = Math.imul(h ^ COMPACT_CODES[i + 2]!, 0x01000193);
      h = Math.imul(h ^ COMPACT_CODES[i + 3]!, 0x01000193);
      const g = avalanche32(h);
      const key = g | 0;
      let slot = g & GRAM_TABLE_MASK;
      while (GRAM_GEN[slot] === gramGen && GRAM_KEYS[slot] !== key) {
        slot = (slot + 1) & GRAM_TABLE_MASK;
      }
      let next: number;
      if (GRAM_GEN[slot] !== gramGen) {
        GRAM_GEN[slot] = gramGen;
        GRAM_KEYS[slot] = key;
        next = 1;
      } else {
        next = GRAM_VALS[slot]! + 1;
      }
      GRAM_VALS[slot] = next;
      if (next > maxGram) maxGram = next;
    }
    if (maxGram >= 5 && (maxGram * 4 * step) / clen >= 0.45) {
      return Math.min(1, Math.round(((maxGram * 4 * step) / totalGrams) * 100) / 100);
    }
  }
  return 0;
}

export function detectRepetitionRatio(nfkc: string): number {
  return detectRepetitionRatioFromCanon(canonicalizeForSpam(nfkc));
}

export interface HeuristicMatch {
  readonly name: string;
  readonly value: number;
  readonly threshold: number;
  readonly points: number;
}

export interface SnapshotFingerprint {
  readonly keyHash: string;
  readonly normalizedSha256: string;
  readonly simhash64: string;
  readonly simHi?: number;
  readonly simLo?: number;
  readonly targetCid: string;
  readonly receivedAtMs: number;
}

export interface PureEvalInput {
  readonly keyHash: string;
  readonly targetCid?: string | undefined;
  readonly normalizedSha256: string;
  readonly simhash64: string;
  readonly linkDensity: number;
  readonly repetitionRatio: number;
  readonly receivedAtMs: number;
  readonly claimedCreatedAtMs?: number | undefined;
  readonly firstSeenAtMs?: number | undefined;
  readonly priorFingerprints: readonly SnapshotFingerprint[];
  readonly thresholds: SpamThresholds;
  readonly rulesVersion: string;
  readonly degraded: boolean;
}

export interface PureEvalOutput {
  readonly score: number;
  readonly heuristics: readonly HeuristicMatch[];
  readonly velocityMatched: boolean;
  readonly coordinatedDistinctKeys: number;
  readonly matchedExactCids: readonly string[];
}

const DAY_MS = 86_400_000;
const TEN_MIN_MS = 600_000;
const HOUR_MS = 3_600_000;

/** Pure deterministic evaluation over normalized features, index snapshot, and thresholds. */
export function evaluatePureHeuristics(input: PureEvalInput): PureEvalOutput {
  const heuristics: HeuristicMatch[] = [];
  const dupWindowMs = input.thresholds.duplicateWindowDays * DAY_MS;

  // Deduplicate by targetCid for idempotency when evaluating an already-indexed submission.
  const seenCids = new Set<string>();
  const priorDistinct: SnapshotFingerprint[] = [];
  for (const fp of input.priorFingerprints) {
    if (input.targetCid !== undefined && fp.targetCid === input.targetCid) continue;
    if (seenCids.has(fp.targetCid)) continue;
    seenCids.add(fp.targetCid);
    priorDistinct.push(fp);
  }

  // 1. duplicate_exact & coordinated campaign check
  const exactMatches: SnapshotFingerprint[] = [];
  const coordinatedKeys = new Set<string>([input.keyHash]);
  for (const fp of priorDistinct) {
    if (fp.receivedAtMs > input.receivedAtMs) continue;
    if (input.receivedAtMs - fp.receivedAtMs <= dupWindowMs && fp.normalizedSha256 === input.normalizedSha256) {
      exactMatches.push(fp);
    }
    if (input.receivedAtMs - fp.receivedAtMs <= DAY_MS && fp.normalizedSha256 === input.normalizedSha256) {
      coordinatedKeys.add(fp.keyHash);
    }
  }
  const exactOccurrences = exactMatches.length + 1;
  if (exactOccurrences >= 2) {
    // 2 -> 25 pts; 3 -> 32 pts (matches spec example); 4 -> 41 pts; 5+ -> 50 pts.
    const pts = Math.min(55, exactOccurrences === 2 ? 25 : exactOccurrences === 3 ? 32 : 32 + (exactOccurrences - 3) * 9);
    heuristics.push({ name: 'duplicate_exact', value: exactOccurrences, threshold: 2, points: pts });
  }

  // 2. duplicate_near (skipped when degraded: exact-hash only)
  if (!input.degraded) {
    const inputSim = parseSimhash64(input.simhash64);
    let nearCount = 0;
    let minDist = SIMHASH_MAX_DISTANCE + 1;
    if (inputSim) {
      for (const fp of priorDistinct) {
        if (fp.receivedAtMs > input.receivedAtMs) continue;
        if (input.receivedAtMs - fp.receivedAtMs > dupWindowMs) continue;
        if (fp.normalizedSha256 === input.normalizedSha256) continue;
        let hiB = fp.simHi;
        let loB = fp.simLo;
        if (hiB === undefined || loB === undefined) {
          const parsed = parseSimhash64(fp.simhash64);
          if (!parsed) continue;
          hiB = parsed.hi;
          loB = parsed.lo;
        }
        const dist = hammingDistance64Ints(inputSim.hi, inputSim.lo, hiB, loB);
        if (dist <= SIMHASH_MAX_DISTANCE) {
          nearCount += 1;
          if (dist < minDist) minDist = dist;
        }
      }
    }
    if (nearCount > 0) {
      const pts = Math.min(45, 22 + (nearCount - 1) * 6);
      heuristics.push({ name: 'duplicate_near', value: minDist, threshold: SIMHASH_MAX_DISTANCE, points: pts });
    }
  }

  // 3. link_density
  if (input.linkDensity >= input.thresholds.linkDensity) {
    const denom = Math.max(0.01, 1 - input.thresholds.linkDensity);
    const pts = Math.min(60, Math.round(20 + ((input.linkDensity - input.thresholds.linkDensity) / denom) * 73));
    heuristics.push({ name: 'link_density', value: input.linkDensity, threshold: input.thresholds.linkDensity, points: pts });
  }

  // 4. velocity (counts first-seen content IDs for this keyHash by store receipt time within 10 min)
  let in10Min = 1; // current submission
  for (const fp of priorDistinct) {
    if (fp.keyHash === input.keyHash && fp.receivedAtMs <= input.receivedAtMs && input.receivedAtMs - fp.receivedAtMs <= TEN_MIN_MS) {
      in10Min += 1;
    }
  }
  const velocityMatched = in10Min >= input.thresholds.velocityPer10Min;
  if (velocityMatched) {
    const pts = Math.min(50, 25 + (in10Min - input.thresholds.velocityPer10Min) * 2);
    heuristics.push({ name: 'velocity', value: in10Min, threshold: input.thresholds.velocityPer10Min, points: pts });
  }

  // 5. backdated_claim (claimedCreatedAt > 24 h behind store receipt time)
  if (input.claimedCreatedAtMs !== undefined) {
    const gapHours = (input.receivedAtMs - input.claimedCreatedAtMs) / HOUR_MS;
    if (gapHours > 24) {
      heuristics.push({ name: 'backdated_claim', value: Math.floor(gapHours), threshold: 24, points: 10 });
    }
  }

  // 6. new_key (measured from store's own first observation)
  if (input.firstSeenAtMs !== undefined) {
    const ageDays = Math.max(0, (input.receivedAtMs - input.firstSeenAtMs) / DAY_MS);
    if (ageDays < input.thresholds.newKeyWindowDays) {
      heuristics.push({ name: 'new_key', value: Math.round(ageDays * 10) / 10, threshold: input.thresholds.newKeyWindowDays, points: 10 });
    }
  }

  // 7. text_repetition (linear-time spam repetition detector, boosted slightly in shadow spam/1.3)
  if (input.repetitionRatio > 0) {
    const base = input.rulesVersion === SHADOW_RULES_VERSION ? 32 : 28;
    const pts = Math.min(40, Math.round(base + input.repetitionRatio * 10));
    heuristics.push({ name: 'text_repetition', value: input.repetitionRatio, threshold: 0.35, points: pts });
  }

  const rawScore = heuristics.reduce((sum, h) => sum + h.points, 0);
  const score = Math.max(0, Math.min(100, Math.round(rawScore)));

  return {
    score,
    heuristics,
    velocityMatched,
    coordinatedDistinctKeys: coordinatedKeys.size >= 3 ? coordinatedKeys.size : 0,
    matchedExactCids: exactMatches.map((m) => m.targetCid),
  };
}
