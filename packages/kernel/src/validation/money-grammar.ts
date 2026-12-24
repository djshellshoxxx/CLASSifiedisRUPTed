export type MoneySign = 'any' | 'positive' | 'nonNegative';

/** Widest amount any grammar accepts. A module may narrow it, never widen it. */
export const MAX_AMOUNT_DIGITS = 78;

/**
 * The one minor-unit money grammar (CTR-MNY-001 MNY-1, DIV-07): a canonical decimal integer with no
 * leading zeros, plus sign or '-0'. Every other definition is this pattern with a sign rule and a bound.
 * Kept free of imports so money code can use it without the schema library.
 */
export function minorAmountPattern(rule: { readonly sign?: MoneySign; readonly maxDigits?: number } = {}): RegExp {
  const { sign = 'any', maxDigits = MAX_AMOUNT_DIGITS } = rule;
  if (!Number.isInteger(maxDigits) || maxDigits < 1 || maxDigits > MAX_AMOUNT_DIGITS) throw new TypeError('Amount digit bound out of range');
  const positive = `[1-9][0-9]{0,${maxDigits - 1}}`;
  const body = sign === 'positive' ? positive : sign === 'nonNegative' ? `0|${positive}` : `0|-?${positive}`;
  return new RegExp(`^(${body})$`);
}
