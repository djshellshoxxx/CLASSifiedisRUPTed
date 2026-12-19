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

/** Synchronous SHA-256 hex digest using @classrup/security (isomorphic, zero node: imports). */
export function sha256HexSync(text: string): string {
  return toHex(sha256(encoder.encode(text)));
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

/** Canonical whitespace/case/homoglyph form for exact duplicate detection across formatting variants. */
export function canonicalizeForHash(nfkc: string, preCanonicalized = false): string {
  const canon = preCanonicalized ? nfkc : canonicalizeForSpam(nfkc);
  const len = canon.length;
  if (len === 0) return '';
  let needsCollapse = false;
  const first = canon.charCodeAt(0);
  const last = canon.charCodeAt(len - 1);
  if (first <= 32 || last <= 32) {
    needsCollapse = true;
  } else {
    let prevSpace = false;
    for (let i = 0; i < len; i++) {
      const c = canon.charCodeAt(i);
      const isWs = c === 32 || (c >= 9 && c <= 13);
      if (c > 127 || (isWs && (c !== 32 || prevSpace))) {
        needsCollapse = true;
        break;
      }
      prevSpace = isWs;
    }
  }
  return needsCollapse ? canon.trim().replace(/\s+/g, ' ') : canon;
}

export function normalizedSha256(nfkc: string, preCanonicalized = false): string {
  return sha256HexSync(canonicalizeForHash(nfkc, preCanonicalized));
}

function hash32Range(str: string, start: number, end: number, seed: number): number {
  let h = seed >>> 0;
  for (let i = start; i < end; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b) >>> 0;
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35) >>> 0;
  return (h ^ (h >>> 16)) >>> 0;
}

const SIMHASH_WEIGHTS = new Int32Array(64);

function addSimhashFeature(weights: Int32Array, hi: number, lo: number): void {
  for (let b = 0; b < 32; b++) {
    weights[b] = (weights[b] ?? 0) + (((lo >>> b) & 1) === 1 ? 1 : -1);
    weights[b + 32] = (weights[b + 32] ?? 0) + (((hi >>> b) & 1) === 1 ? 1 : -1);
  }
}

function isTokenCodePoint(cp: number): boolean {
  if (cp < 128) {
    return (cp >= 48 && cp <= 57) || (cp >= 97 && cp <= 122);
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

/** 64-bit SimHash computed from pre-canonicalized text; O(N) with reusable weights and ASCII fast path. */
export function computeSimhash64FromCanon(canon: string, isAscii = !NON_ASCII_RE.test(canon)): string {
  const len = canon.length;
  if (len === 0) return '0000000000000000';
  const weights = SIMHASH_WEIGHTS;
  weights.fill(0);
  let featureCount = 0;
  let tokenCount = 0;
  let firstTokStart = -1;
  let firstTokEnd = -1;
  const stride = len > 4000 ? Math.ceil(len / 4000) : 1;
  const tokStep = len > 4000 ? Math.ceil(len / 4000) : 1;
  let i = 0;
  if (isAscii) {
    while (i < len) {
      while (i < len) {
        const c = canon.charCodeAt(i);
        if ((c >= 48 && c <= 57) || (c >= 97 && c <= 122)) break;
        i += 1;
      }
      if (i >= len) break;
      const start = i;
      while (i < len) {
        const c = canon.charCodeAt(i);
        if (!((c >= 48 && c <= 57) || (c >= 97 && c <= 122))) break;
        i += 1;
      }
      const end = i;
      tokenCount += 1;
      if (firstTokStart < 0) { firstTokStart = start; firstTokEnd = end; }
      if (tokStep === 1 || (tokenCount % tokStep) === 0) {
        addSimhashFeature(weights, hash32Range(canon, start, end, 0x811c9dc5), hash32Range(canon, start, end, 0x9e3779b9));
        featureCount += 1;
        const tlen = end - start;
        if (tlen >= 6) {
          for (let j = start; j + 2 <= end; j += stride) {
            addSimhashFeature(weights, hash32Range(canon, j, j + 2, 0x27d4eb2d), hash32Range(canon, j, j + 2, 0x165667b1));
            featureCount += 1;
          }
          for (let j = start; j + 3 <= end; j += stride) {
            addSimhashFeature(weights, hash32Range(canon, j, j + 3, 0x85ebca6b), hash32Range(canon, j, j + 3, 0xc2b2ae35));
            featureCount += 1;
          }
        }
      }
    }
  } else {
    while (i < len) {
      while (i < len) {
        const cp = canon.codePointAt(i) ?? 0;
        if (isTokenCodePoint(cp)) break;
        i += cp > 0xffff ? 2 : 1;
      }
      if (i >= len) break;
      const start = i;
      while (i < len) {
        const cp = canon.codePointAt(i) ?? 0;
        if (!isTokenCodePoint(cp)) break;
        i += cp > 0xffff ? 2 : 1;
      }
      const end = i;
      tokenCount += 1;
      if (firstTokStart < 0) { firstTokStart = start; firstTokEnd = end; }
      if (tokStep === 1 || (tokenCount % tokStep) === 0) {
        addSimhashFeature(weights, hash32Range(canon, start, end, 0x811c9dc5), hash32Range(canon, start, end, 0x9e3779b9));
        featureCount += 1;
        const tlen = end - start;
        if (tlen >= 6) {
          for (let j = start; j + 2 <= end; j += stride) {
            addSimhashFeature(weights, hash32Range(canon, j, j + 2, 0x27d4eb2d), hash32Range(canon, j, j + 2, 0x165667b1));
            featureCount += 1;
          }
          for (let j = start; j + 3 <= end; j += stride) {
            addSimhashFeature(weights, hash32Range(canon, j, j + 3, 0x85ebca6b), hash32Range(canon, j, j + 3, 0xc2b2ae35));
            featureCount += 1;
          }
        }
      }
    }
  }
  if (tokenCount === 0) return '0000000000000000';
  if (featureCount < 6 && firstTokStart >= 0) {
    for (let j = firstTokStart; j + 2 <= firstTokEnd; j++) {
      addSimhashFeature(weights, hash32Range(canon, j, j + 2, 0x517cc1b7), hash32Range(canon, j, j + 2, 0x94d049bb));
    }
  }
  let hiOut = 0;
  let loOut = 0;
  for (let b = 0; b < 32; b++) {
    if ((weights[b] ?? 0) > 0) loOut |= 1 << b;
    if ((weights[b + 32] ?? 0) > 0) hiOut |= 1 << b;
  }
  return (hiOut >>> 0).toString(16).padStart(8, '0') + (loOut >>> 0).toString(16).padStart(8, '0');
}

/** 64-bit SimHash as 16 lowercase hex chars; O(N) linear time with zero token-array allocations. */
export function computeSimhash64(nfkc: string): string {
  return computeSimhash64FromCanon(canonicalizeForSpam(nfkc));
}

export function parseSimhash64(hex: string): { readonly hi: number; readonly lo: number } | undefined {
  if (hex.length !== 16) return undefined;
  const hi = Number.parseInt(hex.slice(0, 8), 16);
  const lo = Number.parseInt(hex.slice(8, 16), 16);
  if (Number.isNaN(hi) || Number.isNaN(lo)) return undefined;
  return { hi: hi >>> 0, lo: lo >>> 0 };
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

function extractLinkCharCountFromCanon(canon: string, extraLinks: readonly string[]): number {
  let linkChars = 0;
  const seen = new Set<string>();
  let i = 0;
  const len = canon.length;
  while (i < len) {
    const code = canon.charCodeAt(i);
    if (code <= 32 || code === 0x3000) { i += 1; continue; }
    let end = i;
    let hasDotOrColon = false;
    while (end < len) {
      const c = canon.charCodeAt(end);
      if (c <= 32 || c === 0x3000 || c === 34 || c === 39 || c === 60 || c === 62 || c === 41 || c === 93 || c === 44 || c === 59) break;
      if (c === 46 || c === 58) hasDotOrColon = true;
      end += 1;
    }
    if (hasDotOrColon) {
      const token = canon.slice(i, end);
      const httpIdx = token.indexOf('http://');
      const httpsIdx = token.indexOf('https://');
      const wwwIdx = token.indexOf('www.');
      const urlStart = httpIdx >= 0 ? httpIdx : httpsIdx >= 0 ? httpsIdx : wwwIdx >= 0 ? wwwIdx : -1;
      if (urlStart >= 0) {
        const sub = token.slice(urlStart);
        linkChars += codePointLength(sub);
        seen.add(sub);
      } else if (isDomainLike(token)) {
        linkChars += codePointLength(token);
        seen.add(token);
      }
    }
    i = end + 1;
  }
  for (const raw of extraLinks) {
    const norm = canonicalizeForSpam(raw.normalize('NFKC')).trim();
    if (norm.length > 0 && !seen.has(norm)) {
      seen.add(norm);
      linkChars += codePointLength(norm);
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
  const host = slash >= 0 ? lowerToken.slice(0, slash) : lowerToken;
  const dot = host.lastIndexOf('.');
  if (dot <= 0 || dot >= host.length - 2) return false;
  const tld = host.slice(dot + 1);
  if (tld.length < 2 || tld.length > 12) return false;
  for (let i = 0; i < tld.length; i++) {
    const code = tld.charCodeAt(i);
    if (code < 97 || code > 122) return false;
  }
  const label = host.slice(0, dot);
  if (label.length === 0) return false;
  for (let i = 0; i < label.length; i++) {
    const code = label.charCodeAt(i);
    const valid = (code >= 97 && code <= 122) || (code >= 48 && code <= 57) || code === 45 || code === 46;
    if (!valid) return false;
  }
  return true;
}

export function computeLinkDensityFromCanon(canon: string, nfkcLen: number, codePoints: number, extraLinks: readonly string[] = []): number {
  const linkChars = extractLinkCharCountFromCanon(canon, extraLinks);
  const effectiveCp = canon.length === nfkcLen ? codePoints : codePointLength(canon);
  if (effectiveCp === 0) return linkChars > 0 ? 1 : 0;
  const density = Math.min(1, linkChars / effectiveCp);
  return Math.round(density * 100) / 100;
}

export function computeLinkDensity(nfkc: string, codePoints: number, extraLinks: readonly string[] = []): number {
  return computeLinkDensityFromCanon(canonicalizeForSpam(nfkc), nfkc.length, codePoints, extraLinks);
}

/** Linear-time repetition spam detector across spaced and unspaced scripts after confusable/zero-width folding. */
export function detectRepetitionRatioFromCanon(canon: string, isAscii = !NON_ASCII_RE.test(canon)): number {
  const sample = canon.length > 4000 ? canon.slice(0, 4000) : canon;
  const slen = sample.length;
  if (isAscii) {
    const freq = new Map<string, number>();
    let tokenCount = 0;
    let maxCount = 0;
    let i = 0;
    while (i < slen) {
      while (i < slen) {
        const c = sample.charCodeAt(i);
        if ((c >= 48 && c <= 57) || (c >= 97 && c <= 122)) break;
        i++;
      }
      if (i >= slen) break;
      const start = i;
      while (i < slen) {
        const c = sample.charCodeAt(i);
        if (!((c >= 48 && c <= 57) || (c >= 97 && c <= 122))) break;
        i++;
      }
      tokenCount += 1;
      const tok = sample.slice(start, i);
      const next = (freq.get(tok) ?? 0) + 1;
      freq.set(tok, next);
      if (next > maxCount) maxCount = next;
    }
    if (tokenCount >= 6 && maxCount >= 4 && maxCount / tokenCount >= 0.35) {
      return Math.round((maxCount / tokenCount) * 100) / 100;
    }
  } else {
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
  const compact = sample.replace(/\s+/g, '');
  const clen = compact.length;
  if (clen >= 16) {
    let maxRun = 1;
    let run = 1;
    for (let i = 1; i < clen; i++) {
      if (compact.charCodeAt(i) === compact.charCodeAt(i - 1)) {
        run += 1;
        if (run > maxRun) maxRun = run;
      } else {
        run = 1;
      }
    }
    if (maxRun >= 8) return Math.min(1, Math.round((maxRun / clen) * 100) / 100);
    const gramFreq = new Map<number, number>();
    let maxGram = 0;
    const totalGrams = Math.max(1, clen - 3);
    const step = clen > 2000 ? 2 : 1;
    for (let i = 0; i + 4 <= clen; i += step) {
      const g = hash32Range(compact, i, i + 4, 0x811c9dc5);
      const next = (gramFreq.get(g) ?? 0) + 1;
      gramFreq.set(g, next);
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
