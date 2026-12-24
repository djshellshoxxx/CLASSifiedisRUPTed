// Minor-unit money grammar conformance + differential tests (DIV-07, CTR-MNY-001:MNY-1, IR-003, T-06 in docs/protocol).
// Four grammars for one wire field `amount`: kernel money() (78 digits), commerce parseMinor/money() (10^38-1), the PWA listing editor
// (unbounded non-negative), discovery price filter (<= 1e12). Sibling copies of the same field are pinned in the last describe block:
// mutiny proposal legs and the PWA matching worker (30 digits, non-negative) and governance cashLimit (a JS number, not a string).
// Pins CURRENT behaviour; each row goes red when one side moves. Evidence only; synthetic data.
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { listingEditInput, type EditableListing } from '../../apps/pwa/src/listing-editor.ts';
import { parseMatchingResponse } from '../../apps/pwa/src/matching-worker-protocol.ts';
import { listingSchema } from '../../packages/bazaar/src/index.ts';
import { minorAmountPattern, money as kernelMoney, ok } from '../../packages/kernel/src/index.ts';
import { moneyWireSchema, money as commerceMoney, parseMinor, toWire } from '../../packages/commerce/src/index.ts';
import { privateIntentCriteriaSchema } from '../../packages/blindmatch/src/intents/local/index.ts';
import { localSearchOptionsSchema } from '../../packages/discovery/src/search/local-options.ts';
import { VALUE_MINOR } from '../../packages/mutiny/src/cycle_matching/index.ts';
import { jurisdictions } from '../../packages/governance/src/index.ts';
import { coordinationSchema } from '../../packages/mutiny/src/index.ts';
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

  it('DIV-07-money-grammar divergence index (live): amounts one grammar accepts and a stricter one rejects (kernel-valid but commerce overflow, editor-valid but kernel-invalid)', () => {
    // Recomputed by running every grammar on every row amount NOW, not filtered from the table cells: a silent fix on any side changes
    // these lists even if nobody edits ROWS. The per-row tests above separately pin every cell.
    const live = ROWS.map((r) => ({
      amount: r.amount,
      kernelAny: kernelAccepts(r.amount, 'any'),
      kernelNonNeg: kernelAccepts(r.amount, 'nonNegative'),
      commerce: commerceCode(r.amount),
      editor: editor(r.amount),
      discovery: discoveryMax(r.amount),
    }));
    const shape = (amount: string): string => (amount.startsWith('-') ? `-${amount.length - 1}d` : `${amount.length}d`);
    // kernel accepts (<= 78 digits) but commerce overflows (> 38 digits): 10^38, 39x9, 77x9, 78x9, 10^77, then the negatives.
    expect(live.filter((r) => r.kernelAny && r.commerce === OVF).map((r) => shape(r.amount))).toEqual(['39d', '39d', '77d', '78d', '78d', '-39d', '-78d']);
    // editor accepts (non-negative, unbounded) but kernel nonNegative rejects (> 78 digits).
    expect(live.filter((r) => r.editor === 'ok' && !r.kernelNonNeg).map((r) => shape(r.amount))).toEqual(['79d', '100d']);
    // discovery is the narrowest grammar: nothing it accepts is rejected by commerce.
    expect(live.filter((r) => r.discovery === 'ok' && r.commerce !== 'ok')).toEqual([]);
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

describe('CTR-MNY-001:MNY-1 commerce money() with a bigint input enforces the same symmetric 10^38-1 bound as the string path', () => {
  const code = (amount: bigint | string): string => {
    const r = commerceMoney(amount, 'USD');
    return r.ok ? 'ok' : r.error.code;
  };

  it('CTR-MNY-001:MNY-1 bigint boundary: +/-(10^38 - 1) is ok, +/-10^38 is COMMERCE_MONEY_OVERFLOW (both signs, bigint and string agree)', () => {
    expect(code(-(10n ** 38n))).toBe(OVF);
    expect(code(-(10n ** 38n - 1n))).toBe('ok');
    expect(code(10n ** 38n)).toBe(OVF);
    expect(code(10n ** 38n - 1n)).toBe('ok');
    expect(code(0n)).toBe('ok');
    // The bigint path and the string path agree at every boundary value.
    for (const v of [-(10n ** 38n), -(10n ** 38n - 1n), 10n ** 38n - 1n, 10n ** 38n, 0n]) expect(code(v), String(v)).toBe(code(v.toString()));
    const kept = commerceMoney(-(10n ** 38n - 1n), 'USD');
    expect(kept.ok && kept.value.amount).toBe(-(10n ** 38n - 1n));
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

describe('DIV-07-money-grammar sibling copies of the minor-unit amount (T-06): mutiny proposal legs and the PWA matching worker (30 digits), governance cashLimit (a JS number)', () => {
  // mutiny keeps a module-private `edge` leg schema inside the exported coordinationSchema (packages/mutiny trade_proposals/repository.ts);
  // the PWA matching worker (apps/pwa matching-worker-protocol.ts) keeps its own copy inside the exported parseMatchingResponse. Both write
  // valueMinor as /^(0|[1-9][0-9]{0,29})$/: non-negative decimal string of at most 30 digits, i.e. NARROWER than commerce (38 digits,
  // signed) and kernel (78), and the same cap as i18n parseMoneyInput. governance cashLimit.amountMinor is not a string at all.
  const leg = (valueMinor: unknown): Record<string, unknown> => ({
    giverId: 'giver', receiverId: 'receiver', inventoryItemId: 'item', listingCid: 'listing', wantCid: 'want', valueMinor, currency: 'USD', distanceBucket: 0, wantCreatedAt: 0,
  });
  const mutinyLeg = coordinationSchema.shape.proposal.shape.snapshot.shape.legs.element;
  const mutinyAccepts = (valueMinor: unknown): boolean => mutinyLeg.safeParse(leg(valueMinor)).success;
  const pwaWorkerAccepts = (valueMinor: unknown): boolean => {
    const digest = 'A'.repeat(43);
    try {
      parseMatchingResponse({
        v: 1,
        kind: 'result',
        id: 1,
        outcome: {
          result: {
            suggestions: [{ cycleKey: digest, legs: [leg(valueMinor), leg('1')], score: { participants: 2, imbalancePermille: 0, maxDistanceBucket: 0, oldestWantAgeDays: 0 } }],
            inputHash: digest,
            stats: { nodes: 2, edges: 2, expansions: 1, durationMs: 0, cyclesFound: 1, truncated: 'none' },
          },
          rejected: 0,
          oldestProjectionAt: null,
          trust: 'known-owners-only',
        },
      });
      return true;
    } catch {
      return false;
    }
  };
  const governanceAccepts = (amountMinor: unknown): boolean => jurisdictions.cashLimitSchema.safeParse({ amountMinor, currency: 'USD' }).success;

  const GRAMMAR_30: readonly { readonly amount: string; readonly accepted: boolean; readonly why: string }[] = [
    { amount: '0', accepted: true, why: 'zero' },
    { amount: '1', accepted: true, why: 'one' },
    { amount: nines(30), accepted: true, why: '30 nines = the cap' },
    { amount: oneThenZeros(29), accepted: true, why: '10^29 (30 digits)' },
    { amount: oneThenZeros(30), accepted: false, why: '10^30 (31 digits)' },
    { amount: nines(31), accepted: false, why: '31 nines' },
    { amount: nines(38), accepted: false, why: '38 nines: commerce accepts this amount, these two refuse it' },
    { amount: '-1', accepted: false, why: 'negative: non-negative only (commerce and kernel any-sign accept -1)' },
    { amount: '-0', accepted: false, why: 'negative zero' },
    { amount: '00', accepted: false, why: 'leading zeros' },
    { amount: '01', accepted: false, why: 'leading zero' },
    { amount: '+1', accepted: false, why: 'plus sign' },
    { amount: '1.0', accepted: false, why: 'decimal point' },
    { amount: ' 1', accepted: false, why: 'leading space' },
    { amount: '', accepted: false, why: 'empty string' },
  ];

  for (const row of GRAMMAR_30) {
    it(`DIV-07-money-grammar mutiny leg and PWA worker valueMinor ${JSON.stringify(row.amount.length > 20 ? `<${row.amount.length} chars>` : row.amount)}: ${row.why} -> ${row.accepted ? 'accepted' : 'rejected'} by both (30-digit grammar)`, () => {
      expect(mutinyAccepts(row.amount), 'mutiny coordination leg').toBe(row.accepted);
      expect(pwaWorkerAccepts(row.amount), 'PWA matching worker outcome').toBe(row.accepted);
    });
  }

  it('DIV-07-money-grammar mutiny leg and PWA worker reject every non-string valueMinor (number, bigint, null): strings only, like MNY-1', () => {
    for (const bad of [1, 0, 1.5, 10n, null, undefined, ['1']]) {
      expect(mutinyAccepts(bad), `mutiny ${String(bad)}`).toBe(false);
      expect(pwaWorkerAccepts(bad), `pwa ${String(bad)}`).toBe(false);
    }
  });

  it('DIV-07-money-grammar the two 30-digit copies sit between discovery (12 digits) and commerce (38): maximum all-nines length 30 each; commerce-valid 31..38 digit amounts are refused by both (i18n parseMoneyInput has the same 30 cap)', () => {
    const maxLen = (accepts: (s: string) => boolean): number => {
      let best = 0;
      for (let n = 1; n <= 80; n++) if (accepts(nines(n))) best = n;
      return best;
    };
    expect(maxLen(mutinyAccepts)).toBe(30);
    expect(maxLen(pwaWorkerAccepts)).toBe(30);
    expect(maxLen((x) => commerceCode(x) === 'ok')).toBe(38);
    for (let n = 31; n <= 38; n++) {
      expect(commerceCode(nines(n)), `commerce ${n} nines`).toBe('ok');
      expect(mutinyAccepts(nines(n)) || pwaWorkerAccepts(nines(n)), `30-digit copies refuse ${n} nines`).toBe(false);
    }
  });

  it('DIV-07-money-grammar governance cashLimit.amountMinor is a positive JS safe integer NUMBER (max 9007199254740991, 16 digits), not the MNY-1 decimal string: strings, bigint, zero, negatives and floats are refused', () => {
    expect(governanceAccepts(1)).toBe(true);
    expect(governanceAccepts(100)).toBe(true);
    expect(governanceAccepts(Number.MAX_SAFE_INTEGER)).toBe(true);
    expect(governanceAccepts(Number.MAX_SAFE_INTEGER + 1)).toBe(false);
    for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '100', '1', 100n, null, undefined]) {
      expect(governanceAccepts(bad), `governance ${String(bad)}`).toBe(false);
    }
    // The wire-grammar values commerce, kernel and the 30-digit copies carry do not fit it: a >16 digit amount cannot even be expressed.
    expect(governanceAccepts(Number(nines(17)))).toBe(false);
    expect(jurisdictions.cashLimitSchema.safeParse({ amountMinor: 1, currency: 'usd' }).success).toBe(false);
    expect(jurisdictions.cashLimitSchema.safeParse({ amountMinor: 1, currency: 'USD', extra: 1 }).success).toBe(false);
  });
});

describe('DIV-07 one minor-unit grammar, narrower bounds per module', () => {
  it('DIV-07 one vector list through every grammar records which accept it', () => {
    const price = (value: string) => ({ price: { currency: 'USD', max: value } });
    const grammars: Record<string, (value: string) => boolean> = {
      kernel: (v) => kernelAccepts(v, 'any'),
      commerce: (v) => parseMinor(v).ok,
      dealWire: (v) => moneyWireSchema.safeParse({ amount: v, currency: 'USD' }).success,
      localSearch: (v) => localSearchOptionsSchema.safeParse(price(v)).success,
      blindmatch: (v) => privateIntentCriteriaSchema.safeParse(price(v)).success,
      mutiny: (v) => VALUE_MINOR.test(v),
    };
    const accepted = (value: string) => Object.keys(grammars).filter((name) => grammars[name]!(value)).join(' ');
    const wide = 'kernel localSearch blindmatch';
    expect(accepted('0')).toBe('kernel commerce localSearch blindmatch mutiny');
    expect(accepted('-0')).toBe('');
    expect(accepted('01')).toBe('');
    expect(accepted(oneThenZeros(29))).toBe('kernel commerce dealWire localSearch blindmatch mutiny');
    expect(accepted(nines(38))).toBe('kernel commerce dealWire localSearch blindmatch');
    expect(accepted(oneThenZeros(38))).toBe(wide);
    expect(accepted(nines(78))).toBe(wide);
    expect(accepted(nines(79))).toBe('');
    expect(() => minorAmountPattern({ maxDigits: 79 })).toThrow(TypeError);
  });
});
