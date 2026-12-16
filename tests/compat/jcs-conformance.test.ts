// JCS (RFC 8785) conformance + differential tests: kernel canonicalJson vs security canonicalizeBytes vs federation
// strictCanonicalJson vs the protocol-port oracle (port.canonicalize). Ids are requirement_id values of
// planning/compliance/compliance-matrix.json (DIV-04, IR-005 in docs/protocol/INTERFACE_REQUESTS.md, T-04 in TEMP_ADAPTERS.md).
// Pins CURRENT behaviour. A divergence row goes red the moment someone fixes it (or breaks it further): then the protocol
// team decides, the assertion is flipped and the matrix row is updated. Evidence only; synthetic data.
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { jcsCodePointOrder } from '../../packages/protocol-port/src/oracles/jcs-codepoint-order.ts';
import {
  LONE_HIGH,
  LONE_LOW,
  bytesToHex,
  canonicalOutcomes,
  canonicalizers,
  fuzz,
  hexToBytes,
  loadFixture,
  nestArrays,
  nestObjects,
  portCanonical,
  utf8,
} from './support/protocol-impls.ts';
import { canonicalizeBytes } from '../../packages/security/src/index.ts';
import { canonicalJson } from '../../packages/kernel/src/index.ts';
import { strictCanonicalJson } from '../../packages/federation/src/index.ts';

interface Rfc8785 {
  vectors: { name: string; inputJson: string; expectedCanonical: string; expectedHex?: string }[];
  numberSamples: { ieee754Hex: string; expected: string }[];
}
const rfc8785 = loadFixture<Rfc8785>('rfc8785.json');

const doubleFromHex = (hex: string): number => new DataView(hexToBytes(hex).buffer).getFloat64(0, false);

describe('DIV-04-canonical-json RFC 8785 fixture: kernel, security, federation and the port produce the vector bytes', () => {
  it('DIV-04-canonical-json sections 3.2.2 / 3.2.3 / 3.2.4 vectors: every implementation matches expectedCanonical and expectedHex', async () => {
    expect(rfc8785.vectors.length).toBeGreaterThanOrEqual(2);
    for (const v of rfc8785.vectors) {
      const input = JSON.parse(v.inputJson) as unknown;
      expect(canonicalizers.kernel(input), `kernel ${v.name}`).toBe(v.expectedCanonical);
      expect(canonicalizers.security(input), `security ${v.name}`).toBe(v.expectedCanonical);
      expect(canonicalizers.federation(input), `federation ${v.name}`).toBe(v.expectedCanonical);
      expect(await portCanonical(input), `port ${v.name}`).toBe(`value:${v.expectedCanonical}`);
      if (v.expectedHex !== undefined) {
        expect(bytesToHex(canonicalizeBytes(input)), `security bytes ${v.name}`).toBe(v.expectedHex);
        expect(bytesToHex(utf8(canonicalJson(input))), `kernel bytes ${v.name}`).toBe(v.expectedHex);
      }
    }
  });

  it('DIV-04-canonical-json IEEE-754 number samples (-0, 5e-324, 1e+23 neighbours, 1e+21 edge): every implementation prints the RFC 8785 3.2.2.3 form', async () => {
    expect(rfc8785.numberSamples.length).toBeGreaterThanOrEqual(20);
    for (const s of rfc8785.numberSamples) {
      const n = doubleFromHex(s.ieee754Hex);
      expect(canonicalizers.kernel(n), `kernel ${s.ieee754Hex}`).toBe(s.expected);
      expect(canonicalizers.security(n), `security ${s.ieee754Hex}`).toBe(s.expected);
      expect(canonicalizers.federation(n), `federation ${s.ieee754Hex}`).toBe(s.expected);
      expect(await portCanonical(n), `port ${s.ieee754Hex}`).toBe(`value:${s.expected}`);
    }
  });

  it('DIV-04-canonical-json UTF-16 code unit key order, not code point order: the code point oracle differs on the astral/U+E000 sample, the four implementations do not', async () => {
    const vector = rfc8785.vectors.find((v) => v.name.includes('UTF-16 sorting'));
    expect(vector).toBeDefined();
    const input = JSON.parse(vector!.inputJson) as unknown;
    // Astral key U+1F600 (surrogates D83D DE00) sorts BEFORE U+E000..U+FFFF in UTF-16 order, AFTER them in code point order.
    expect(jcsCodePointOrder(input)).not.toBe(vector!.expectedCanonical);
    expect(canonicalizers.kernel(input)).toBe(vector!.expectedCanonical);
    expect(await portCanonical(input)).toBe(`value:${vector!.expectedCanonical}`);
    const probe = { [U_FFFF]: 2, [U_E000]: 3, '\u{1f600}': 1, a: 4 };
    expect(canonicalizers.security(probe)).toBe(`{"a":4,"\u{1f600}":1,"${U_E000}":3,"${U_FFFF}":2}`);
    expect(jcsCodePointOrder(probe)).toBe(`{"a":4,"${U_E000}":3,"${U_FFFF}":2,"\u{1f600}":1}`);
  });
});

// ---- IR-005 edge table. Each cell is the exact outcome string (see support/protocol-impls.ts `outcome`). ----
interface EdgeRow {
  readonly name: string;
  readonly value: () => unknown;
  readonly kernel: string;
  readonly security: string;
  readonly federation: string;
  readonly port: string;
}
// Since the port split its canonicalization-family codes (wave 1c, packages/protocol-port errors.ts PORT_ERROR_MEANING): an in-memory VALUE
// outside the JSON domain is PORT_CANONICALIZATION_FAILED, nesting beyond 32 is PORT_LIMIT_EXCEEDED; PORT_NOT_CANONICAL now means "WIRE text
// is not strict JSON" (verify input) and is never what port.canonicalize returns for a value.
const CANON_FAILED = 'reject:PORT_CANONICALIZATION_FAILED';
const LIMIT_EXCEEDED = 'reject:PORT_LIMIT_EXCEEDED';
const agree = (text: string): Omit<EdgeRow, 'name' | 'value'> => ({
  kernel: `value:${text}`,
  security: `value:${text}`,
  federation: `value:${text}`,
  port: `value:${text}`,
});
/** Strict three reject (port code PORT_CANONICALIZATION_FAILED unless `port` says otherwise); kernel outcome given verbatim. */
const strictRejects = (kernel: string, security: string, federation: string, port: string = CANON_FAILED): Omit<EdgeRow, 'name' | 'value'> => ({
  kernel,
  security,
  federation,
  port,
});
const NOT_JSON = 'throw:Error:Not a JSON value';
// V8 words a native stack overflow "Maximum call stack size exceeded"; other engines (and future V8 releases) word it differently.
// Only the CLASS is pinned: any RangeError counts as the stack overflow, while a plain Error (a coded-style rejection) or a
// differently classed throw still differs from the cell. Applied to every implementation's outcome, not just kernel's.
const STACK_OVERFLOW = 'throw:RangeError:<engine-worded stack overflow>';
const engineNeutral = (outcome: string): string => (outcome.startsWith('throw:RangeError:') ? STACK_OVERFLOW : outcome);
const DEL = String.fromCharCode(0x7f);
const U_E000 = String.fromCharCode(0xe000);
const U_FFFF = String.fromCharCode(0xffff);
const LS = String.fromCharCode(0x2028);

const tagged = new (class Tagged {
  toJSON(): string {
    return 'x';
  }
})();
const withGetter = {
  get a(): number {
    return 1;
  },
};
const withHidden = Object.defineProperty({ x: 1 }, 'h', { value: 2, enumerable: false });
const nullProto = Object.assign(Object.create(null) as Record<string, number>, { b: 1, a: 2 });
const protoKey = JSON.parse('{"__proto__":1,"a":2}') as unknown;
const cyclic: Record<string, unknown> = {};
cyclic['self'] = cyclic;

const OFF_BY_ONE_ARRAYS = 'NEW: federation depth off-by-one: 33 levels of EMPTY arrays pass federation, fail security and the port';
const OFF_BY_ONE_OBJECTS = 'NEW: federation depth off-by-one: 33 levels of EMPTY objects pass federation, fail security and the port';

const EDGE_ROWS: readonly EdgeRow[] = [
  // ---- all four agree ----
  { name: 'negative zero member prints 0', value: () => [-0], ...agree('[0]') },
  { name: 'negative zero top level prints 0', value: () => -0, ...agree('0') },
  {
    name: 'huge and tiny doubles (1e21 switch, 1e-7 switch, max, min subnormal, 2^53)',
    value: () => [1e21, 1e-7, 1.7976931348623157e308, 5e-324, 123456789012345680000, 9007199254740992, 0.000001, -1e-7],
    ...agree('[1e+21,1e-7,1.7976931348623157e+308,5e-324,123456789012345680000,9007199254740992,0.000001,-1e-7]'),
  },
  {
    name: 'astral key before U+E000 before U+FFFF (UTF-16 order)',
    value: () => ({ [U_FFFF]: 2, [U_E000]: 3, '\u{1f600}': 1, a: 4 }),
    ...agree(`{"a":4,"\u{1f600}":1,"${U_E000}":3,"${U_FFFF}":2}`),
  },
  { name: 'integer-like keys sort as strings', value: () => ({ 10: 1, 2: 2, a: 3, 1: 4 }), ...agree('{"1":4,"10":1,"2":2,"a":3}') },
  { name: 'well-formed surrogate pair in key and value', value: () => ({ '\u{1f600}': '\u{1f600}' }), ...agree('{"\u{1f600}":"\u{1f600}"}') },
  {
    name: 'control characters, quote, backslash, slash, DEL, U+2028',
    value: () => `\b\f\n\r\t\u0000\u001f"\\/${DEL}${LS}`,
    ...agree(`"\\b\\f\\n\\r\\t\\u0000\\u001f\\"\\\\/${DEL}${LS}"`),
  },
  { name: 'null-prototype object', value: () => nullProto, ...agree('{"a":2,"b":1}') },
  { name: 'own __proto__ member (from JSON.parse)', value: () => protoKey, ...agree('{"__proto__":1,"a":2}') },
  { name: 'empty containers', value: () => ({ b: {}, a: [] }), ...agree('{"a":[],"b":{}}') },
  { name: '32 levels of arrays (security maxDepth 32)', value: () => nestArrays(32), ...agree(`${'['.repeat(32)}1${']'.repeat(32)}`) },
  // ---- kernel accepts, strict three reject (named IR-005 divergences) ----
  { name: 'undefined object member: kernel drops it', value: () => ({ a: 1, b: undefined }), ...strictRejects('value:{"a":1}', NOT_JSON, NOT_JSON) },
  { name: 'undefined array element: kernel prints null', value: () => [1, undefined], ...strictRejects('value:[1,null]', NOT_JSON, NOT_JSON) },
  { name: 'top-level undefined: kernel prints null', value: () => undefined, ...strictRejects('value:null', NOT_JSON, NOT_JSON) },
  {
    name: 'function and symbol members: kernel drops them',
    value: () => ({ a: 1, f() {}, s: Symbol('x') }),
    ...strictRejects('value:{"a":1}', NOT_JSON, NOT_JSON),
  },
  {
    name: 'own toJSON function: kernel honours it',
    value: () => ({ a: 1, toJSON: () => ({ z: 9 }) }),
    ...strictRejects('value:{"z":9}', 'throw:Error:toJSON is not allowed', NOT_JSON),
  },
  {
    name: 'Date: kernel honours toJSON',
    value: () => new Date(0),
    ...strictRejects('value:"1970-01-01T00:00:00.000Z"', 'throw:Error:Not a plain JSON object', 'throw:Error:Not a JSON object'),
  },
  {
    name: 'class instance with prototype toJSON: kernel honours it',
    value: () => tagged,
    ...strictRejects('value:"x"', 'throw:Error:Not a plain JSON object', 'throw:Error:Not a JSON object'),
  },
  {
    name: 'Map: kernel prints {}',
    value: () => new Map([['k', 1]]),
    ...strictRejects('value:{}', 'throw:Error:Not a plain JSON object', 'throw:Error:Not a JSON object'),
  },
  {
    name: 'Uint8Array: kernel prints index keys',
    value: () => new Uint8Array([1, 2]),
    ...strictRejects('value:{"0":1,"1":2}', 'throw:Error:Not a plain JSON object', 'throw:Error:Not a JSON object'),
  },
  {
    name: 'accessor property: kernel invokes the getter',
    value: () => withGetter,
    ...strictRejects('value:{"a":1}', 'throw:Error:Accessor or non-enumerable property is not allowed', 'throw:Error:Invalid object property'),
  },
  {
    name: 'non-enumerable property: kernel silently drops it',
    value: () => withHidden,
    ...strictRejects('value:{"x":1}', 'throw:Error:Accessor or non-enumerable property is not allowed', 'throw:Error:Invalid object property'),
  },
  {
    name: 'symbol-keyed property: kernel drops it',
    value: () => ({ [Symbol('k')]: 1 }),
    ...strictRejects('value:{}', 'throw:Error:Symbols are not allowed', NOT_JSON),
  },
  {
    name: 'lone high surrogate in a value: kernel emits an ASCII escape',
    value: () => ({ a: LONE_HIGH }),
    ...strictRejects('value:{"a":"\\ud800"}', 'throw:Error:Lone surrogate is not allowed', 'throw:Error:Invalid Unicode'),
  },
  {
    name: 'lone low surrogate in a key: kernel emits an ASCII escape',
    value: () => ({ [LONE_LOW]: 1 }),
    ...strictRejects('value:{"\\udc00":1}', 'throw:Error:Lone surrogate key is not allowed', 'throw:Error:Invalid Unicode'),
  },
  {
    name: 'sparse array: kernel emits INVALID JSON ([1,,3])',
    value: () => [1, , 3], // eslint-disable-line no-sparse-arrays
    ...strictRejects('value:[1,,3]', 'throw:Error:Sparse or decorated array is not allowed', 'throw:Error:Sparse or decorated array'),
  },
  {
    name: '33 levels of arrays: kernel has no depth limit',
    value: () => nestArrays(33),
    ...strictRejects(`value:${'['.repeat(33)}1${']'.repeat(33)}`, 'throw:Error:JSON depth exceeded', 'throw:Error:JSON complexity exceeded', LIMIT_EXCEEDED),
  },
  // ---- every implementation rejects, but with different error classes ----
  {
    name: 'bigint: kernel TypeError, strict three plain Error',
    value: () => ({ a: 1n }),
    ...strictRejects('throw:TypeError:canonicalJson: bigint must be encoded as a string', NOT_JSON, NOT_JSON),
  },
  {
    name: 'NaN: kernel TypeError, strict three plain Error',
    value: () => [Number.NaN],
    ...strictRejects('throw:TypeError:canonicalJson: non-finite number', 'throw:Error:Non-finite number is not allowed', NOT_JSON),
  },
  {
    name: 'Infinity: kernel TypeError, strict three plain Error',
    value: () => [Number.POSITIVE_INFINITY],
    ...strictRejects('throw:TypeError:canonicalJson: non-finite number', 'throw:Error:Non-finite number is not allowed', NOT_JSON),
  },
  // ---- NEW divergences found by this suite (not in IR-005 text) ----
  {
    name: 'NEW: cycle: kernel overflows the stack (RangeError), strict three give a coded-style rejection',
    value: () => cyclic,
    ...strictRejects(STACK_OVERFLOW, 'throw:Error:Cyclic JSON', 'throw:Error:Cyclic JSON'),
  },
  {
    name: OFF_BY_ONE_ARRAYS,
    value: () => nestArrays(32, []),
    kernel: `value:${'['.repeat(33)}${']'.repeat(33)}`,
    security: 'throw:Error:JSON depth exceeded',
    federation: `value:${'['.repeat(33)}${']'.repeat(33)}`,
    port: LIMIT_EXCEEDED,
  },
  {
    name: OFF_BY_ONE_OBJECTS,
    value: () => nestObjects(32, {}),
    kernel: `value:${'{"a":'.repeat(32)}{}${'}'.repeat(32)}`,
    security: 'throw:Error:JSON depth exceeded',
    federation: `value:${'{"a":'.repeat(32)}{}${'}'.repeat(32)}`,
    port: LIMIT_EXCEEDED,
  },
];

describe('DIV-04-canonical-json IR-005 edge table: exact outcome of kernel, security, federation and the port per edge', () => {
  for (const row of EDGE_ROWS) {
    it(`DIV-04-canonical-json edge: ${row.name}`, async () => {
      const got = canonicalOutcomes(row.value());
      expect(engineNeutral(got.kernel), 'kernel canonicalJson').toBe(row.kernel);
      expect(engineNeutral(got.security), 'security canonicalizeBytes').toBe(row.security);
      expect(engineNeutral(got.federation), 'federation strictCanonicalJson').toBe(row.federation);
      expect(await portCanonical(row.value()), 'protocol-port canonicalize').toBe(row.port);
    });
  }

  it('DIV-04-canonical-json 200000 levels of arrays: kernel overflows the stack, security/federation/port reject by depth limit (the port as the coded PORT_LIMIT_EXCEEDED)', async () => {
    const deep = nestArrays(200_000);
    const got = canonicalOutcomes(deep);
    expect(engineNeutral(got.kernel)).toBe(STACK_OVERFLOW);
    expect(engineNeutral(got.security)).toBe('throw:Error:JSON depth exceeded');
    expect(engineNeutral(got.federation)).toBe('throw:Error:JSON complexity exceeded');
    expect(await portCanonical(deep)).toBe(LIMIT_EXCEEDED);
  });

  // The divergence index. Recomputed from LIVE outcomes (every implementation is run on every row's value again here), NOT filtered from
  // the table cells above: a silent fix or a new break changes these name lists even if nobody edits EDGE_ROWS. The per-row tests
  // above separately pin every cell, so the lists below are what the implementations do right now.
  const accepted = (o: string): boolean => o.startsWith('value:');
  const liveRows = async (): Promise<{ name: string; kernel: string; security: string; federation: string; port: string }[]> =>
    Promise.all(
      EDGE_ROWS.map(async (r) => {
        const o = canonicalOutcomes(r.value());
        return { name: r.name, kernel: o.kernel, security: o.security, federation: o.federation, port: await portCanonical(r.value()) };
      }),
    );

  it('DIV-04-canonical-json divergence index (live): rows where kernel accepts and security rejects (kernel domain is wider than IR-005 domain)', async () => {
    const names = (await liveRows()).filter((r) => accepted(r.kernel) && !accepted(r.security)).map((r) => r.name);
    expect(names).toEqual([
      'undefined object member: kernel drops it',
      'undefined array element: kernel prints null',
      'top-level undefined: kernel prints null',
      'function and symbol members: kernel drops them',
      'own toJSON function: kernel honours it',
      'Date: kernel honours toJSON',
      'class instance with prototype toJSON: kernel honours it',
      'Map: kernel prints {}',
      'Uint8Array: kernel prints index keys',
      'accessor property: kernel invokes the getter',
      'non-enumerable property: kernel silently drops it',
      'symbol-keyed property: kernel drops it',
      'lone high surrogate in a value: kernel emits an ASCII escape',
      'lone low surrogate in a key: kernel emits an ASCII escape',
      'sparse array: kernel emits INVALID JSON ([1,,3])',
      '33 levels of arrays: kernel has no depth limit',
      OFF_BY_ONE_ARRAYS,
      OFF_BY_ONE_OBJECTS,
    ]);
  });

  it('DIV-04-canonical-json divergence index (live): rows where federation and security disagree on accept/reject (only the depth off-by-one)', async () => {
    const names = (await liveRows()).filter((r) => accepted(r.federation) !== accepted(r.security)).map((r) => r.name);
    expect(names).toEqual([OFF_BY_ONE_ARRAYS, OFF_BY_ONE_OBJECTS]);
  });

  it('DIV-04-canonical-json divergence index (live): the port never disagrees with security on accept/reject (it wraps security canonicalizeBytes)', async () => {
    const rows = await liveRows();
    expect(rows.filter((r) => accepted(r.port) !== accepted(r.security)).map((r) => r.name)).toEqual([]);
    // A port rejection is always one of the two coded canonicalization verdicts, and which one follows security's own reason:
    // the depth guard is a LIMIT, everything else is a value outside the JSON domain.
    for (const r of rows) {
      if (!accepted(r.port)) expect(r.port, r.name).toBe(r.security === 'throw:Error:JSON depth exceeded' ? LIMIT_EXCEEDED : CANON_FAILED);
    }
  });

  it('DIV-04-canonical-json divergence index (live): where kernel and security both accept, the bytes are identical', async () => {
    for (const r of await liveRows()) {
      if (accepted(r.kernel) && accepted(r.security)) expect(r.kernel, r.name).toBe(r.security);
    }
  });
});

// ---- fast-check properties (seeded) ----
const wellFormedString = fc.string({ unit: 'binary', maxLength: 12 });
const finiteDouble = fc.oneof(
  fc.double({ noNaN: true, noDefaultInfinity: true }),
  fc.constantFrom(-0, 0, 1e21, 1e-7, 5e-324, 1.7976931348623157e308, 9007199254740992),
  fc.integer(),
);
const { jsonTree } = fc.letrec<{ jsonTree: unknown; leaf: unknown }>((tie) => ({
  leaf: fc.oneof(fc.constant(null), fc.boolean(), finiteDouble, wellFormedString),
  jsonTree: fc.oneof(
    { maxDepth: 4, depthSize: 'small' },
    tie('leaf'),
    fc.array(tie('jsonTree'), { maxLength: 4 }),
    fc.array(fc.tuple(wellFormedString, tie('jsonTree')), { maxLength: 4 }).map((pairs) => {
      const o: Record<string, unknown> = {};
      for (const [k, v] of pairs) Object.defineProperty(o, k, { value: v, enumerable: true, writable: true, configurable: true });
      return o;
    }),
  ),
}));

function reverseKeys(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(reverseKeys);
  if (v !== null && typeof v === 'object') {
    const o: Record<string, unknown> = {};
    for (const k of Object.keys(v).reverse()) {
      Object.defineProperty(o, k, { value: reverseKeys((v as Record<string, unknown>)[k]), enumerable: true, writable: true, configurable: true });
    }
    return o;
  }
  return v;
}

function keysAscendingEverywhere(v: unknown): boolean {
  if (Array.isArray(v)) return v.every(keysAscendingEverywhere);
  if (v !== null && typeof v === 'object') {
    const keys = Object.keys(v);
    for (let i = 1; i < keys.length; i++) if (!(keys[i - 1]! < keys[i]!)) return false; // JS string < is UTF-16 code unit order
    return keys.every((k) => keysAscendingEverywhere((v as Record<string, unknown>)[k]));
  }
  return true;
}

describe('DIV-04-canonical-json properties (seed 20261216): plain finite JSON canonicalizes identically everywhere', () => {
  it('DIV-04-canonical-json property: kernel == security == federation == port on plain finite JSON, and the output is canonical JSON', async () => {
    await fc.assert(
      fc.asyncProperty(jsonTree, async (value) => {
        const text = canonicalizers.security(value);
        expect(canonicalizers.kernel(value)).toBe(text);
        expect(canonicalizers.federation(value)).toBe(text);
        expect(await portCanonical(value)).toBe(`value:${text}`);
        // Independent checks that do not reuse any of the four implementations.
        const reparsed = JSON.parse(text) as unknown;
        expect(canonicalizers.security(reparsed)).toBe(text); // idempotent
        expect(keysAscendingEverywhere(reparsed)).toBe(true); // UTF-16 code unit order at every level
        expect(canonicalizers.kernel(reverseKeys(value))).toBe(text); // insertion order irrelevant
        expect(/\s(?=(?:[^"\\]|\\.)*$)/.test(text.replace(/"(?:[^"\\]|\\.)*"/g, '""'))).toBe(false); // no insignificant whitespace
      }),
      fuzz(400),
    );
  });

  it('DIV-04-canonical-json property: arbitrary JS values (Date, Map, Set, bigint, sparse, typed arrays, null-proto, boxed): security ok <=> federation ok <=> port ok; when ok, kernel prints identical bytes', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.anything({
          maxDepth: 3,
          withBigInt: true,
          withDate: true,
          withMap: true,
          withSet: true,
          withNullPrototype: true,
          withObjectString: true,
          withSparseArray: true,
          withTypedArray: true,
          withBoxedValues: true,
          stringUnit: 'binary',
        }),
        async (value) => {
          const secOk = canonicalOutcomes(value);
          const portOut = await portCanonical(value);
          const secAccepts = secOk.security.startsWith('value:');
          expect(secOk.federation.startsWith('value:'), 'federation agrees with security').toBe(secAccepts);
          expect(portOut.startsWith('value:'), 'port agrees with security').toBe(secAccepts);
          if (secAccepts) {
            expect(secOk.kernel).toBe(secOk.security);
            expect(portOut).toBe(secOk.security);
          }
        },
      ),
      fuzz(500),
    );
  });

  it('DIV-04-canonical-json property: out-of-domain injection anywhere: strict three and the port always reject, kernel follows the divergence class table', async () => {
    type Kind = 'undefined' | 'bigint' | 'toJSON' | 'lone-surrogate' | 'nan' | 'symbol-key' | 'date';
    const inject: Record<Kind, { make: () => unknown; kernel: 'accepts' | 'throws' }> = {
      undefined: { make: () => undefined, kernel: 'accepts' },
      bigint: { make: () => 5n, kernel: 'throws' },
      toJSON: { make: () => ({ toJSON: () => 1 }), kernel: 'accepts' },
      'lone-surrogate': { make: () => LONE_HIGH, kernel: 'accepts' },
      nan: { make: () => Number.NaN, kernel: 'throws' },
      'symbol-key': { make: () => ({ [Symbol('k')]: 1 }), kernel: 'accepts' },
      date: { make: () => new Date(0), kernel: 'accepts' },
    };
    const kinds = Object.keys(inject) as Kind[];
    await fc.assert(
      fc.asyncProperty(jsonTree, fc.constantFrom(...kinds), fc.constantFrom('member', 'element', 'nested'), async (base, kind, where) => {
        const bad = inject[kind].make();
        const wrapped: unknown = where === 'member' ? { ok: base, bad } : where === 'element' ? [base, bad] : { deep: [{ x: bad }], ok: base };
        const o = canonicalOutcomes(wrapped);
        expect(o.security.startsWith('throw:'), `security rejects ${kind}`).toBe(true);
        expect(o.federation.startsWith('throw:'), `federation rejects ${kind}`).toBe(true);
        expect(await portCanonical(wrapped)).toBe(CANON_FAILED);
        expect(o.kernel.startsWith(inject[kind].kernel === 'accepts' ? 'value:' : 'throw:TypeError'), `kernel ${kind}: ${o.kernel}`).toBe(true);
      }),
      fuzz(300),
    );
  });
});

describe('DIV-04-canonical-json federation strictCanonicalJson adds size limits the others lack (named divergence)', () => {
  it('DIV-04-canonical-json 50001-element array: federation rejects, kernel and security accept the same bytes; federation words the size-limit hit as "Sparse or decorated array" (a MISLEADING message: the array is dense, the cause is the length > maxNodes pre-check)', async () => {
    const wide = Array.from({ length: 50_001 }, () => 1);
    expect(Object.keys(wide)).toHaveLength(50_001); // dense: nothing sparse or decorated about it
    const o = canonicalOutcomes(wide);
    // Exact pin (was a loose either/or). If federation ever reports this as 'JSON complexity exceeded' (the honest wording) this row
    // goes red on purpose: update the pin and tell the federation owner the misleading message is fixed.
    expect(o.federation).toBe('throw:Error:Sparse or decorated array');
    expect(o.kernel.startsWith('value:[1,1,')).toBe(true);
    expect(o.security).toBe(o.kernel);
    expect(await portCanonical(wide)).toBe(o.security);
  });

  it('DIV-04-canonical-json 50001-key object: federation rejects with "JSON complexity exceeded" (the node counter, correctly worded this time), kernel and security accept the same bytes', async () => {
    const wide: Record<string, number> = {};
    for (let i = 0; i < 50_001; i++) wide[`k${i}`] = 1;
    const o = canonicalOutcomes(wide);
    expect(o.federation).toBe('throw:Error:JSON complexity exceeded');
    expect(o.kernel.startsWith('value:{"k0":1,"k1":1,')).toBe(true);
    expect(o.security).toBe(o.kernel);
    expect(await portCanonical(wide)).toBe(o.security);
  });

  it('DIV-04-canonical-json federation node budget boundary: the container itself is a node, so 49999 members pass and 50000 members are "JSON complexity exceeded" (array and object)', () => {
    const outcomeOf = (v: unknown): string => {
      try {
        strictCanonicalJson(v);
        return 'accepted';
      } catch (e) {
        return `${(e as Error).constructor.name}:${(e as Error).message}`;
      }
    };
    const arrayOf = (n: number): number[] => Array.from({ length: n }, () => 1);
    const objectOf = (n: number): Record<string, number> => {
      const o: Record<string, number> = {};
      for (let i = 0; i < n; i++) o[`k${i}`] = 1;
      return o;
    };
    expect(outcomeOf(arrayOf(49_999))).toBe('accepted');
    expect(outcomeOf(arrayOf(50_000))).toBe('Error:JSON complexity exceeded');
    expect(outcomeOf(objectOf(49_999))).toBe('accepted');
    expect(outcomeOf(objectOf(50_000))).toBe('Error:JSON complexity exceeded');
  });

  it('DIV-04-canonical-json string of 1 MiB + 1 code units: federation rejects (Envelope too large), kernel, security and the port accept', async () => {
    const big = 'a'.repeat(1024 * 1024 + 1);
    const o = canonicalOutcomes(big);
    expect(o.federation).toBe('throw:Error:Envelope too large');
    expect(o.kernel).toBe(`value:"${big}"`);
    expect(o.security).toBe(o.kernel);
    expect(await portCanonical(big)).toBe(o.security);
    expect(() => strictCanonicalJson(big, { maxBytes: 2 * 1024 * 1024 })).not.toThrow();
    expect(canonicalJson(big).length).toBe(big.length + 2);
  });
});
