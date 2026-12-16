// Minor-unit money grammar conformance + differential tests (DIV-07, CTR-MNY-001:MNY-1, IR-003, T-06 in docs/protocol).
// Four grammars for one wire field `amount`: kernel money() (78 digits), commerce parseMinor/money() (10^38-1), the PWA listing editor
// (unbounded non-negative), discovery price filter (<= 1e12). Pins CURRENT behaviour; each row goes red when one side moves.
// Evidence only; synthetic data.
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { listingEditInput, type EditableListing } from '../../apps/pwa/src/listing-editor.ts';
import { listingSchema } from '../../packages/bazaar/src/index.ts';
import { money as kernelMoney, ok } from '../../packages/kernel/src/index.ts';
import { money as commerceMoney, parseMinor, toWire } from '../../packages/commerce/src/index.ts';
import { MAX_PRICE_MINOR, validateFilter, type FilterPorts } from '../../packages/discovery/src/search/filter/index.ts';
import { parseMoneyInput } from '../../packages/i18n/src/internationalization/currencies/index.ts';
import { fuzz } from './support/protocol-impls.ts';

type Sign = 'any' | 'nonNegative' | 'positive';
const kernelAccepts = (amount: string, sign: Sign): boolean => kernelMoney({ sign }).safeParse({ amount, currency: 'USD' }).success;
const commerceCode = (amount: string): string => {
  const r = parseMinor(amount);
  return r.ok ? 'ok' : r.error.code;
};

const row = { id: 'listing-1', revision: 1, data: { kind: 'wanted', categoryId: 'c', tags: [], locale: 'en' } } as unknown as EditableListing;
function editor(amount: string): 'ok' | 'reject' | 'empty' {
  const form = new FormData();
  form.set('amount', amount);
  form.set('title', 'abc');
  try {
    const out = listingEditInput(row, form) as { value?: { amount: string } };
    if (out.value === undefined) return 'empty';
    return out.value.amount === amount ? 'ok' : 'reject';
  } catch {
    return 'reject';
  }
}

const ports: FilterPorts = { categories: { expand: () => ok(null) }, currencies: { isRegistered: () => ok(true) } };
function discoveryMax(max: unknown): 'ok' | 'reject' {
  return validateFilter({ price: { currency: 'USD', max } }, ports).ok ? 'ok' : 'reject';
}

const nines = (n: number): string => '9'.repeat(n);
const oneThenZeros = (zeros: number): string => `1${'0'.repeat(zeros)}`;

interface Row {
  readonly amount: string;
  readonly label: string;
  readonly kernelAny: boolean;
  readonly kernelNonNeg: boolean;
  readonly kernelPositive: boolean;
  readonly commerce: string;
  readonly editor: 'ok' | 'reject' | 'empty';
  readonly discovery: 'ok' | 'reject';
}
const OVF = 'COMMERCE_MONEY_OVERFLOW';
const INV = 'COMMERCE_MONEY_INVALID';
const BAD_TEXT = (label: string, amount: string): Row => ({ amount, label, kernelAny: false, kernelNonNeg: false, kernelPositive: false, commerce: INV, editor: 'reject', discovery: 'reject' });
const ROWS: readonly Row[] = [
  { amount: '0', label: 'zero', kernelAny: true, kernelNonNeg: true, kernelPositive: false, commerce: 'ok', editor: 'ok', discovery: 'ok' },
  { amount: '-0', label: 'negative zero: rejected by every grammar (signOk, parseMinor, editor, discovery string)', kernelAny: false, kernelNonNeg: false, kernelPositive: false, commerce: INV, editor: 'reject', discovery: 'reject' },
  { amount: '1', label: 'one', kernelAny: true, kernelNonNeg: true, kernelPositive: true, commerce: 'ok', editor: 'ok', discovery: 'ok' },
  { amount: '-1', label: 'minus one: only signed grammars', kernelAny: true, kernelNonNeg: false, kernelPositive: false, commerce: 'ok', editor: 'reject', discovery: 'reject' },
  BAD_TEXT('leading zeros 00', '00'),
  BAD_TEXT('leading zero 01', '01'),
  BAD_TEXT('plus sign', '+1'),
  BAD_TEXT('decimal point', '1.0'),
  BAD_TEXT('exponent', '1e3'),
  BAD_TEXT('leading space', ' 1'),
  BAD_TEXT('trailing space', '1 '),
  BAD_TEXT('fullwidth digit', String.fromCharCode(0xff11)),
  BAD_TEXT('arabic-indic digits', String.fromCharCode(0x661, 0x662)),
  { amount: '', label: 'empty string: editor treats it as "no value", everything else rejects', kernelAny: false, kernelNonNeg: false, kernelPositive: false, commerce: INV, editor: 'empty', discovery: 'reject' },
  { amount: nines(12), label: '12 digits (999999999999 < 1e12)', kernelAny: true, kernelNonNeg: true, kernelPositive: true, commerce: 'ok', editor: 'ok', discovery: 'ok' },
  { amount: oneThenZeros(12), label: '10^12 exactly = MAX_PRICE_MINOR (13 digits)', kernelAny: true, kernelNonNeg: true, kernelPositive: true, commerce: 'ok', editor: 'ok', discovery: 'ok' },
  { amount: oneThenZeros(13), label: '10^13: discovery cap exceeded', kernelAny: true, kernelNonNeg: true, kernelPositive: true, commerce: 'ok', editor: 'ok', discovery: 'reject' },
  { amount: nines(13), label: '13 nines > MAX_PRICE_MINOR', kernelAny: true, kernelNonNeg: true, kernelPositive: true, commerce: 'ok', editor: 'ok', discovery: 'reject' },
  { amount: nines(38), label: '38 nines = 10^38-1: commerce MAX', kernelAny: true, kernelNonNeg: true, kernelPositive: true, commerce: 'ok', editor: 'ok', discovery: 'reject' },
  { amount: oneThenZeros(38), label: '10^38 (39 digits): commerce overflow, kernel ok', kernelAny: true, kernelNonNeg: true, kernelPositive: true, commerce: OVF, editor: 'ok', discovery: 'reject' },
  { amount: nines(39), label: '39 nines', kernelAny: true, kernelNonNeg: true, kernelPositive: true, commerce: OVF, editor: 'ok', discovery: 'reject' },
  { amount: nines(77), label: '77 nines', kernelAny: true, kernelNonNeg: true, kernelPositive: true, commerce: OVF, editor: 'ok', discovery: 'reject' },
  { amount: nines(78), label: '78 nines: kernel MAX (AMOUNT_RE {0,77} after the first digit)', kernelAny: true, kernelNonNeg: true, kernelPositive: true, commerce: OVF, editor: 'ok', discovery: 'reject' },
  { amount: oneThenZeros(77), label: '10^77 (78 digits)', kernelAny: true, kernelNonNeg: true, kernelPositive: true, commerce: OVF, editor: 'ok', discovery: 'reject' },
  { amount: nines(79), label: '79 nines: kernel rejects, editor accepts', kernelAny: false, kernelNonNeg: false, kernelPositive: false, commerce: OVF, editor: 'ok', discovery: 'reject' },
  { amount: nines(100), label: '100 nines: editor has no upper bound', kernelAny: false, kernelNonNeg: false, kernelPositive: false, commerce: OVF, editor: 'ok', discovery: 'reject' },
  { amount: `-${nines(38)}`, label: 'minus 38 nines: commerce symmetric MAX', kernelAny: true, kernelNonNeg: false, kernelPositive: false, commerce: 'ok', editor: 'reject', discovery: 'reject' },
  { amount: `-${nines(39)}`, label: 'minus 39 nines: commerce overflow', kernelAny: true, kernelNonNeg: false, kernelPositive: false, commerce: OVF, editor: 'reject', discovery: 'reject' },
  { amount: `-${nines(78)}`, label: 'minus 78 nines: kernel signed MAX', kernelAny: true, kernelNonNeg: false, kernelPositive: false, commerce: OVF, editor: 'reject', discovery: 'reject' },
  { amount: `-${nines(79)}`, label: 'minus 79 nines: kernel rejects', kernelAny: false, kernelNonNeg: false, kernelPositive: false, commerce: OVF, editor: 'reject', discovery: 'reject' },
  { amount: 'x'.repeat(39), label: '39 junk chars: commerce INVALID (length gate passes)', kernelAny: false, kernelNonNeg: false, kernelPositive: false, commerce: INV, editor: 'reject', discovery: 'reject' },
  { amount: 'x'.repeat(40), label: '40 junk chars: commerce says OVERFLOW (length gate runs BEFORE the grammar), not INVALID', kernelAny: false, kernelNonNeg: false, kernelPositive: false, commerce: OVF, editor: 'reject', discovery: 'reject' },
];

describe('DIV-07-money-grammar boundary table: one amount string through kernel, commerce, PWA editor and discovery', () => {
  for (const r of ROWS) {
    it(`DIV-07-money-grammar ${JSON.stringify(r.amount.length > 20 ? `<${r.amount.length} chars>${r.amount.slice(0, 3)}` : r.amount)}: ${r.label}`, () => {
      expect(kernelAccepts(r.amount, 'any'), 'kernel money any').toBe(r.kernelAny);
      expect(kernelAccepts(r.amount, 'nonNegative'), 'kernel money nonNegative').toBe(r.kernelNonNeg);
      expect(kernelAccepts(r.amount, 'positive'), 'kernel money positive').toBe(r.kernelPositive);
      expect(commerceCode(r.amount), 'commerce parseMinor').toBe(r.commerce);
      const asMoney = commerceMoney(r.amount, 'USD');
      expect(asMoney.ok ? 'ok' : asMoney.error.code, 'commerce money()').toBe(r.commerce);
      expect(editor(r.amount), 'PWA listingEditInput').toBe(r.editor);
      expect(discoveryMax(r.amount), 'discovery price.max (string)').toBe(r.discovery);
    });
  }

  it('DIV-07-money-grammar divergence index: amounts one grammar accepts and a stricter one rejects (kernel-valid but commerce overflow, editor-valid but kernel-invalid)', () => {
    const shape = (amount: string): string => (amount.startsWith('-') ? `-${amount.length - 1}d` : `${amount.length}d`);
    // kernel accepts (<= 78 digits) but commerce overflows (> 38 digits): 10^38, 39x9, 77x9, 78x9, 10^77, then the negatives.
    expect(ROWS.filter((r) => r.kernelAny && r.commerce === OVF).map((r) => shape(r.amount))).toEqual(['39d', '39d', '77d', '78d', '78d', '-39d', '-78d']);
    // editor accepts (non-negative, unbounded) but kernel nonNegative rejects (> 78 digits).
    expect(ROWS.filter((r) => r.editor === 'ok' && !r.kernelNonNeg).map((r) => shape(r.amount))).toEqual(['79d', '100d']);
    // discovery is the narrowest grammar: nothing it accepts is rejected by commerce.
    expect(ROWS.filter((r) => r.discovery === 'ok' && r.commerce !== 'ok')).toEqual([]);
  });

  it('DIV-07-money-grammar maximum all-nines digit length accepted per grammar: discovery 12, commerce 38, kernel 78, editor unbounded (>= 100)', () => {
    const maxLen = (accepts: (s: string) => boolean): number => {
      let best = 0;
      for (let n = 1; n <= 120; n++) if (accepts(nines(n))) best = n;
      return best;
    };
    expect(maxLen((s) => discoveryMax(s) === 'ok')).toBe(12);
    expect(maxLen((s) => commerceCode(s) === 'ok')).toBe(38);
    expect(maxLen((s) => kernelAccepts(s, 'nonNegative'))).toBe(78);
    expect(maxLen((s) => editor(s) === 'ok')).toBe(120);
  });

  it('DIV-07-money-grammar the editor accepts input the downstream bazaar listingSchema (kernel money nonNegative) rejects: 79 digits pass the form, fail the command schema', () => {
    const form = new FormData();
    form.set('amount', nines(79));
    form.set('title', 'abc');
    const out = listingEditInput(row, form) as { value: { amount: string; currency: string } };
    expect(out.value.amount).toBe(nines(79));
    expect(listingSchema.shape.value.safeParse(out.value).success).toBe(false);
    expect(listingSchema.shape.value.safeParse({ amount: nines(78), currency: 'CAD' }).success).toBe(true);
  });

  it('DIV-07-money-grammar discovery: MAX_PRICE_MINOR is 1e12; number path accepts negative zero while the string path rejects "-0" (NEW divergence, very low)', () => {
    expect(MAX_PRICE_MINOR).toBe(1_000_000_000_000);
    expect(discoveryMax(MAX_PRICE_MINOR)).toBe('ok');
    expect(discoveryMax(MAX_PRICE_MINOR + 1)).toBe('reject');
    expect(discoveryMax('-0')).toBe('reject');
    expect(discoveryMax(-0)).toBe('ok');
    expect(discoveryMax(1.5)).toBe('reject');
    expect(discoveryMax(Number.NaN)).toBe('reject');
    expect(discoveryMax(-1)).toBe('reject');
    expect(discoveryMax(10n ** 3n)).toBe('reject'); // bigint is not accepted on the number path
  });
});

describe('DIV-07-money-grammar fifth grammar: i18n parseMoneyInput (typed locale text -> minor string)', () => {
  const usd0 = { code: 'JPY', exponent: 0, kind: 'iso' } as const;
  const usd2 = { code: 'USD', exponent: 2, kind: 'iso' } as const;
  const parse = (text: string, spec: typeof usd0 | typeof usd2): string => {
    const r = parseMoneyInput(text, spec, 'en-US');
    return r.ok ? `ok:${r.value}` : r.error.code;
  };

  it('DIV-07-money-grammar i18n caps the MINOR string at 30 digits (narrower than commerce 38): 30 digits ok, 31 digits I18N_MONEY_TOO_LARGE, and the commerce-valid 38 digits are refused', () => {
    expect(parse(nines(30), usd0)).toBe(`ok:${nines(30)}`);
    expect(parse(nines(31), usd0)).toBe('I18N_MONEY_TOO_LARGE');
    expect(parse(nines(38), usd0)).toBe('I18N_MONEY_TOO_LARGE'); // commerce accepts this amount
    expect(commerceCode(nines(38))).toBe('ok');
    expect(parse(`${nines(28)}.99`, usd2)).toBe(`ok:${nines(30)}`); // 28 whole digits + 2 fraction digits = 30 minor digits
    expect(parse(`${nines(29)}.99`, usd2)).toBe('I18N_MONEY_TOO_LARGE');
  });

  it('DIV-07-money-grammar i18n normalizes typed negative zero to "0" (rejected as "-0" by the wire grammars, accepted as input), keeps -1, rejects fractions beyond the currency exponent', () => {
    expect(parse('-0', usd0)).toBe('ok:0');
    expect(parse('-0.00', usd2)).toBe('ok:0');
    expect(parse('-1', usd0)).toBe('ok:-1');
    expect(parse('1.005', usd2)).toBe('I18N_MONEY_PRECISION');
    expect(kernelAccepts('-0', 'any')).toBe(false);
  });

  it('DIV-07-money-grammar property: every minor string i18n produces is accepted by commerce parseMinor and kernel money() (i18n output is a subset of both wire grammars)', () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 34 }).chain((n) => fc.string({ unit: fc.constantFrom(...'0123456789'.split('')), minLength: n, maxLength: n })), fc.boolean(), (digits, negative) => {
        const r = parseMoneyInput(`${negative ? '-' : ''}${digits}`, usd0, 'en-US');
        if (!r.ok) return;
        expect(commerceCode(r.value)).toBe('ok');
        expect(kernelAccepts(r.value, 'any')).toBe(true);
      }),
      fuzz(300),
    );
  });
});

describe('CTR-MNY-001:MNY-1 Money = {amount: decimal-integer string of minor units, currency}; bigint in code, never float', () => {
  it('CTR-MNY-001:MNY-1 kernel money() accepts only string amounts: numbers (even integers), bigint, floats and exponents are rejected', () => {
    const schema = kernelMoney();
    expect(schema.safeParse({ amount: '100', currency: 'USD' }).success).toBe(true);
    for (const amount of [100, 1.5, 100n, Number.NaN, null, undefined, ['1'], { v: '1' }]) {
      expect(schema.safeParse({ amount, currency: 'USD' }).success, String(amount)).toBe(false);
    }
    expect(schema.safeParse({ amount: '100', currency: 'USD', extra: 1 }).success).toBe(false); // strictObject
  });

  it('CTR-MNY-001:MNY-1 commerce holds bigint in code and prints the exact decimal string on the wire (toWire round trip)', () => {
    const m = commerceMoney('123456789012345678901234567890', 'USD');
    expect(m.ok).toBe(true);
    if (!m.ok) return;
    expect(typeof m.value.amount).toBe('bigint');
    const wire = toWire(m.value);
    expect(wire.ok && wire.value).toEqual({ amount: '123456789012345678901234567890', currency: 'USD' });
    expect(commerceMoney(5n, 'USD').ok).toBe(true);
    // A float never reaches bigint: money() demands a string or a bigint.
    expect(commerceMoney(1.5 as unknown as string, 'USD').ok).toBe(false);
    expect(commerceMoney(5 as unknown as string, 'USD').ok).toBe(false);
  });
});

describe('DIV-07-money-grammar properties (seed 20261216): the four grammars form a strictness chain on canonical non-negative decimals', () => {
  const canonicalNonNegative = fc.integer({ min: 1, max: 100 }).chain((len) =>
    fc.tuple(fc.integer({ min: 1, max: 9 }), fc.string({ unit: fc.constantFrom(...'0123456789'.split('')), minLength: len - 1, maxLength: len - 1 })).map(([d, rest]) => `${d}${rest}`),
  );

  it('DIV-07-money-grammar property: discovery(string) => commerce => kernel nonNegative => editor, for every canonical non-negative decimal string', () => {
    fc.assert(
      fc.property(fc.oneof(canonicalNonNegative, fc.constant('0')), (s) => {
        const d = discoveryMax(s) === 'ok';
        const c = commerceCode(s) === 'ok';
        const k = kernelAccepts(s, 'nonNegative');
        const e = editor(s) === 'ok';
        if (d) expect(c).toBe(true);
        if (c) expect(k).toBe(true);
        if (k) expect(e).toBe(true);
        // exact thresholds
        expect(c).toBe(s.length <= 38);
        expect(k).toBe(s.length <= 78);
        expect(e).toBe(true);
        expect(d).toBe(s.length <= 13 && BigInt(s) <= BigInt(MAX_PRICE_MINOR));
      }),
      fuzz(600),
    );
  });

  it('DIV-07-money-grammar property: on canonical negative decimals commerce (|x| < 10^38) is a subset of kernel (<= 78 digits); editor and discovery reject all negatives', () => {
    fc.assert(
      fc.property(canonicalNonNegative, (digits) => {
        const s = `-${digits}`;
        const c = commerceCode(s) === 'ok';
        const k = kernelAccepts(s, 'any');
        expect(c).toBe(digits.length <= 38);
        expect(k).toBe(digits.length <= 78);
        if (c) expect(k).toBe(true);
        expect(kernelAccepts(s, 'nonNegative')).toBe(false);
        expect(editor(s)).toBe('reject');
        expect(discoveryMax(s)).toBe('reject');
      }),
      fuzz(300),
    );
  });

  it('DIV-07-money-grammar property: arbitrary text is never accepted by commerce unless it is a canonical decimal (no sign junk, no leading zeros, no whitespace), and commerce => kernel any', () => {
    const text = fc.oneof(
      fc.string({ unit: fc.constantFrom('0', '1', '9', '-', '+', '.', 'e', ' ', '\n', 'x'), maxLength: 12 }),
      fc.string({ unit: 'binary', maxLength: 6 }),
    );
    fc.assert(
      fc.property(text, (s) => {
        const c = commerceCode(s) === 'ok';
        const canonical = /^(?:0|-?[1-9][0-9]*)$/.test(s);
        expect(c).toBe(canonical);
        if (c) expect(kernelAccepts(s, 'any')).toBe(true);
      }),
      fuzz(400),
    );
  });
});
