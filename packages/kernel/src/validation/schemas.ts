import { isDecodableDid } from '../ids/did-key.ts';
// Shared zod validators: UUIDv7, RFC 3339 timestamps, code-point-bounded strings, Money shape (CTR-ID-001, CTR-MNY-001, SCH-6).
import * as z from 'zod';
import { isUuidV7, type Id } from '../ids/uuidv7.ts';

export { z };

/** Strict object: unknown keys are rejected (SCH-2). */
export const strictObject = z.strictObject;

/** The one UUIDv7 rule (DIV-10) with a plain `string` output; uuidv7() is the branded form. */
export function uuidv7String() {
  return z.string().max(36).refine((v): boolean => isUuidV7(v), { params: { code: 'INVALID_UUIDV7' } });
}

export function uuidv7<T extends string = string>() {
  return uuidv7String().transform((v) => v as Id<T>);
}

const TS_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

export function isTimestamp(v: string): boolean {
  if (!TS_RE.test(v)) return false;
  const ms = Date.parse(v);
  return !Number.isNaN(ms) && new Date(ms).toISOString() === v;
}

/** RFC 3339 UTC timestamp with millisecond precision (ID-7). */
export function timestamp() {
  return z.string().max(24).refine(isTimestamp, { params: { code: 'INVALID_TIMESTAMP' } });
}

export function codePointLength(s: string): number {
  let n = 0;
  for (const _ of s) n++;
  return n;
}

/** A did:key the one codec can decode (DIV-06). A prefix check alone admits identifiers no signature can ever match. */
export function decodableDid() {
  return z.string().max(128).refine(isDecodableDid, { params: { code: 'INVALID_DID_KEY' } });
}

export interface BoundedStringOptions {
  readonly min?: number;
  readonly max: number;
}

/** String bounded in Unicode code points, not UTF-16 units (SCH-6). */
export function boundedString(opts: BoundedStringOptions) {
  const min = opts.min ?? 0;
  return z
    .string()
    .max(opts.max * 2, { abort: true }) // UTF-16 units: the declared ceiling; the code point bound is below
    .refine((v) => codePointLength(v) >= min, { params: { code: 'TOO_SMALL' }, abort: true })
    .refine((v) => codePointLength(v) <= opts.max, { params: { code: 'TOO_BIG' } });
}

export type MoneySign = 'any' | 'positive' | 'nonNegative';

/** Widest amount any grammar accepts. A module may narrow it, never widen it. */
export const MAX_AMOUNT_DIGITS = 78;

/**
 * The one minor-unit money grammar (CTR-MNY-001 MNY-1, DIV-07): a canonical decimal integer with no
 * leading zeros, plus sign or '-0'. Every other definition is this pattern with a sign rule and a bound.
 */
export function minorAmountPattern(rule: { readonly sign?: MoneySign; readonly maxDigits?: number } = {}): RegExp {
  const { sign = 'any', maxDigits = MAX_AMOUNT_DIGITS } = rule;
  if (!Number.isInteger(maxDigits) || maxDigits < 1 || maxDigits > MAX_AMOUNT_DIGITS) throw new TypeError('Amount digit bound out of range');
  const positive = `[1-9][0-9]{0,${maxDigits - 1}}`;
  const body = sign === 'positive' ? positive : sign === 'nonNegative' ? `0|${positive}` : `0|-?${positive}`;
  return new RegExp(`^(${body})$`);
}

const AMOUNT_RE = minorAmountPattern();
const CURRENCY_RE = /^[A-Z][A-Z0-9]{2,9}$/;

function signOk(amount: string, sign: MoneySign): boolean {
  if (sign === 'any') return amount !== '-0';
  if (amount.startsWith('-')) return false;
  return sign === 'nonNegative' || amount !== '0';
}

/** Money = {amount: decimal integer string of minor units, currency: 3-10 uppercase} (MNY-1). */
export function money(opts: { readonly sign?: MoneySign } = {}) {
  const sign = opts.sign ?? 'any';
  return z.strictObject({
    amount: z
      .string()
      .max(MAX_AMOUNT_DIGITS + 1)
      .refine((v) => v === '-0' || AMOUNT_RE.test(v), { params: { code: 'INVALID_AMOUNT' }, abort: true })
      .refine((v) => signOk(v, sign), { params: { code: 'INVALID_SIGN' } }),
    currency: z.string().max(10).refine((v) => CURRENCY_RE.test(v), { params: { code: 'INVALID_CURRENCY' } }),
  });
}

/** Revision numbers start at 1 (CTR-ID-001 ID-4). */
export function revision() {
  return z.int().min(1);
}
