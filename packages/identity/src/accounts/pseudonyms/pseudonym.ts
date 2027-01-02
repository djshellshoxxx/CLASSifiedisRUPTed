// F07.S01.M01 pseudonym validation (V01-V03): NFKC normalization, UTS #39 Highly Restrictive scripts,
// confusable skeleton mapping, and reserved skeleton set.
import { codePointLength, defineErrors, err, ok, type AppError, type Result } from '@classrup/kernel';

export const SKELETON_VERSION = '16.0.0';
export const MIN_PSEUDONYM_CODE_POINTS = 3;
export const MAX_PSEUDONYM_CODE_POINTS = 32;

export const RESERVED_NAMES = [
  'admin',
  'administrator',
  'moderator',
  'support',
  'classrup',
  'operator',
  'staff',
  'official',
  'system',
  'root',
  'null',
] as const;

export const pseudonymErrors = defineErrors({
  IDENTITY_PSEUDONYM_INVALID: { status: 422, retryable: false },
  IDENTITY_PSEUDONYM_RESERVED: { status: 422, retryable: false },
  IDENTITY_PSEUDONYM_TAKEN: { status: 409, retryable: false },
  IDENTITY_PSEUDONYM_CONFUSABLE: { status: 409, retryable: false },
  IDENTITY_PSEUDONYM_COOLDOWN: { status: 429, retryable: false },
  IDENTITY_DEVICE_LIMIT: { status: 409, retryable: false },
  IDENTITY_LINK_INVALID: { status: 422, retryable: false },
  IDENTITY_LAST_DEVICE_KEY: { status: 409, retryable: false },
  IDENTITY_ROOT_KEY_REQUIRED: { status: 403, retryable: false },
  SECURITY_KEY_UNAUTHORIZED: { status: 403, retryable: false },
});

// UTS #39 curated confusable prototype mapping for case-folded code points (Latin/Cyrillic/Greek/digits/symbols).
const CONFUSABLE_MAP: Readonly<Record<string, string>> = {
  // Digit & Latin lookalikes
  '0': 'o',
  '1': 'l',
  'ı': 'i',
  'i': 'l',
  'ȷ': 'j',
  'ſ': 'f',
  'ß': 'ss',
  'æ': 'ae',
  'œ': 'oe',
  'ø': 'o',
  'đ': 'd',
  'ł': 'l',
  // Cyrillic -> Latin confusables (case-folded)
  '\u0430': 'a', // а
  '\u0432': 'b', // в
  '\u0441': 'c', // с
  '\u0501': 'd', // ԁ
  '\u0435': 'e', // е
  '\u0454': 'e', // є
  '\u04bb': 'h', // һ
  '\u0456': 'l', // і
  '\u04cf': 'l', // ӏ
  '\u0458': 'j', // ј
  '\u043a': 'k', // к
  '\u043c': 'm', // м
  '\u043d': 'h', // н
  '\u043e': 'o', // о
  '\u0440': 'p', // р
  '\u0455': 's', // ѕ
  '\u0442': 't', // т
  '\u0443': 'y', // у
  '\u04af': 'y', // ү
  '\u0445': 'x', // х
  '\u0475': 'v', // ѵ
  '\u0433': 'r', // г
  '\u0451': 'e', // ё
  '\u0457': 'l', // ї
  // Greek -> Latin confusables (case-folded)
  '\u03b1': 'a', // α
  '\u03b2': 'b', // β
  '\u03b5': 'e', // ε
  '\u03b7': 'n', // η
  '\u03b9': 'l', // ι
  '\u03ba': 'k', // κ
  '\u03bc': 'u', // μ
  '\u03bd': 'v', // ν
  '\u03bf': 'o', // ο
  '\u03c1': 'p', // ρ
  '\u03c2': 'c', // ς
  '\u03c3': 'o', // σ
  '\u03c4': 't', // τ
  '\u03c5': 'u', // υ
  '\u03c7': 'x', // χ
  // Separators fold to hyphen in skeleton to catch foo_bar vs foo-bar vs foo.bar
  '_': '-',
  '.': '-',
};

// Forbidden code points: control, format (incl. RTL override & ZWJ/ZWNJ), private-use, surrogates, unassigned, whitespace.
const FORBIDDEN_CP_RE = /[\p{Cc}\p{Cf}\p{Co}\p{Cs}\p{Cn}\p{Zl}\p{Zp}\u034F\u061C\u115F\u1160\u17B4\u17B5\u180B-\u180E\u200B-\u200F\u202A-\u202E\u2060-\u206F\u3164\uFE00-\uFE0F\uFEFF\uFFA0]/u;
const ALLOWED_CHAR_RE = /^[\p{L}\p{M}\p{Nd}_.-]+$/u;
const SEPARATOR_RE = /^[_.-]|[_.-]$|[_.-]{2}/;
const ALL_DIGITS_RE = /^\p{Nd}+$/u;

const SCRIPT_DETECTORS: readonly (readonly [string, RegExp])[] = [
  ['Latin', /\p{Script=Latin}/u],
  ['Cyrillic', /\p{Script=Cyrillic}/u],
  ['Greek', /\p{Script=Greek}/u],
  ['Han', /\p{Script=Han}/u],
  ['Hiragana', /\p{Script=Hiragana}/u],
  ['Katakana', /\p{Script=Katakana}/u],
  ['Hangul', /\p{Script=Hangul}/u],
  ['Bopomofo', /\p{Script=Bopomofo}/u],
  ['Arabic', /\p{Script=Arabic}/u],
  ['Hebrew', /\p{Script=Hebrew}/u],
  ['Devanagari', /\p{Script=Devanagari}/u],
  ['Thai', /\p{Script=Thai}/u],
  ['Bengali', /\p{Script=Bengali}/u],
  ['Tamil', /\p{Script=Tamil}/u],
  ['Armenian', /\p{Script=Armenian}/u],
  ['Georgian', /\p{Script=Georgian}/u],
  ['Ethiopic', /\p{Script=Ethiopic}/u],
];

const COMMON_OR_INHERITED_RE = /^[\p{Script=Common}\p{Script=Inherited}]$/u;

function scriptsOf(value: string): Set<string> {
  const scripts = new Set<string>();
  for (const ch of value) {
    if (COMMON_OR_INHERITED_RE.test(ch)) continue;
    let matched = false;
    for (const [name, re] of SCRIPT_DETECTORS) {
      if (re.test(ch)) {
        scripts.add(name);
        matched = true;
        break;
      }
    }
    if (!matched) {
      scripts.add('Other');
    }
  }
  return scripts;
}

/**
 * UTS #39 Highly Restrictive script check:
 * - Single script (excluding Common and Inherited), OR
 * - Latin + {Han, Hiragana, Katakana} (Japanese), OR
 * - Latin + {Han, Bopomofo}, OR
 * - Latin + {Han, Hangul} (Korean).
 */
export function isHighlyRestrictiveScript(value: string): boolean {
  const scripts = scriptsOf(value);
  if (scripts.size <= 1) return true;
  if (scripts.has('Other')) return false;
  const subsetOf = (allowed: ReadonlySet<string>): boolean => {
    for (const s of scripts) {
      if (!allowed.has(s)) return false;
    }
    return true;
  };
  if (subsetOf(new Set(['Latin', 'Han', 'Hiragana', 'Katakana']))) return true;
  if (subsetOf(new Set(['Latin', 'Han', 'Bopomofo']))) return true;
  if (subsetOf(new Set(['Latin', 'Han', 'Hangul']))) return true;
  return false;
}

/** NFKC normalization and trim. */
export function normalizePseudonym(raw: string): string {
  return raw.normalize('NFKC').trim();
}

/**
 * Deterministic UTS #39-style confusable skeleton over the case-folded NFKC form.
 * Idempotent: pseudonymSkeleton(pseudonymSkeleton(x)) === pseudonymSkeleton(x).
 */
export function pseudonymSkeleton(raw: string): string {
  const folded = normalizePseudonym(raw).toLowerCase().normalize('NFD');
  let mapped = '';
  for (const ch of folded) {
    // Strip combining diacritical marks so accented homoglyphs collapse to base prototypes.
    if (/\p{M}/u.test(ch)) continue;
    mapped += CONFUSABLE_MAP[ch] ?? ch;
  }
  return mapped.normalize('NFKC');
}

export const RESERVED_SKELETONS: ReadonlySet<string> = new Set(
  RESERVED_NAMES.map(name => pseudonymSkeleton(name)),
);

export type PseudonymReasonCode =
  | 'FORBIDDEN_CODE_POINT'
  | 'LENGTH_OUT_OF_RANGE'
  | 'INVALID_CHARACTERS'
  | 'INVALID_SEPARATOR'
  | 'ALL_DIGITS'
  | 'MIXED_SCRIPT'
  | 'RESERVED'
  | 'TAKEN'
  | 'CONFUSABLE';

export interface PseudonymAnalysis {
  readonly valid: boolean;
  readonly normalized: string;
  readonly skeleton: string;
  readonly skeletonVersion: string;
  readonly reasons: readonly PseudonymReasonCode[];
}

/** Pure local analysis of pseudonym format, script restrictions, and reserved skeletons (V01-V03). */
export function analyzePseudonym(raw: string): PseudonymAnalysis {
  const reasons: PseudonymReasonCode[] = [];
  if (typeof raw !== 'string' || FORBIDDEN_CP_RE.test(raw)) {
    return {
      valid: false,
      normalized: '',
      skeleton: '',
      skeletonVersion: SKELETON_VERSION,
      reasons: ['FORBIDDEN_CODE_POINT'],
    };
  }
  const normalized = normalizePseudonym(raw);
  if (FORBIDDEN_CP_RE.test(normalized)) {
    reasons.push('FORBIDDEN_CODE_POINT');
  }
  const len = codePointLength(normalized);
  if (len < MIN_PSEUDONYM_CODE_POINTS || len > MAX_PSEUDONYM_CODE_POINTS) {
    reasons.push('LENGTH_OUT_OF_RANGE');
  }
  if (normalized.length === 0 || !ALLOWED_CHAR_RE.test(normalized)) {
    reasons.push('INVALID_CHARACTERS');
  }
  if (SEPARATOR_RE.test(normalized)) {
    reasons.push('INVALID_SEPARATOR');
  }
  if (normalized.length > 0 && ALL_DIGITS_RE.test(normalized)) {
    reasons.push('ALL_DIGITS');
  }
  if (normalized.length > 0 && !isHighlyRestrictiveScript(normalized)) {
    reasons.push('MIXED_SCRIPT');
  }
  const skeleton = pseudonymSkeleton(normalized);
  if (skeleton.length > 0 && RESERVED_SKELETONS.has(skeleton)) {
    reasons.push('RESERVED');
  }
  return {
    valid: reasons.length === 0,
    normalized,
    skeleton,
    skeletonVersion: SKELETON_VERSION,
    reasons,
  };
}

export interface ValidatedPseudonym {
  readonly normalized: string;
  readonly skeleton: string;
  readonly skeletonVersion: string;
}

/** Validates V01, V02, V03 and returns exact CTR-ERR-001 error codes. */
export function validatePseudonym(raw: string): Result<ValidatedPseudonym, AppError> {
  const analysis = analyzePseudonym(raw);
  if (!analysis.valid) {
    if (analysis.reasons.length === 1 && analysis.reasons[0] === 'RESERVED') {
      return err(pseudonymErrors.make('IDENTITY_PSEUDONYM_RESERVED'));
    }
    if (analysis.reasons.includes('RESERVED') && !analysis.reasons.some(r => r !== 'RESERVED')) {
      return err(pseudonymErrors.make('IDENTITY_PSEUDONYM_RESERVED'));
    }
    // Format/script violations take precedence over reserved if both fail, except pure reserved
    const formatFailure = analysis.reasons.some(r => r !== 'RESERVED');
    return err(
      pseudonymErrors.make(formatFailure ? 'IDENTITY_PSEUDONYM_INVALID' : 'IDENTITY_PSEUDONYM_RESERVED'),
    );
  }
  return ok({
    normalized: analysis.normalized,
    skeleton: analysis.skeleton,
    skeletonVersion: analysis.skeletonVersion,
  });
}
