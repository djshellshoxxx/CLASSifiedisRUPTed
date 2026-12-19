#!/usr/bin/env node
// Differential vectors for classrupted-codec, produced by the CANONICAL TypeScript implementation
// (packages/security/src/cryptography/primitives.ts: parseStrictJson, jcs, decodeBase64url, ...).
// Read-only import of repo sources (Node >= 22.18 strips types natively). Deterministic: fixed
// seed, no clock, no OS randomness. Synthetic data only.
//   node protocol/test-vectors/crypto/gen/gen-codec-differential.mjs > protocol/test-vectors/crypto/codec-differential.json
const repo = new URL('../../../../', import.meta.url);
const prim = await import(new URL('packages/security/src/cryptography/primitives.ts', repo).href);
const { parseStrictJson, jcs, decodeBase64url, encodeBase64url, decodeBase64, encodeBase64 } = prim;

// ---------- deterministic PRNG (xorshift32; same recipe as the repo's seeded tests) ----------
let state = 20261216;
const rnd = () => {
  state ^= state << 13; state >>>= 0;
  state ^= state >>> 17;
  state ^= state << 5; state >>>= 0;
  return state;
};
const pick = (arr) => arr[rnd() % arr.length];
const int = (lo, hi) => lo + (rnd() % (hi - lo + 1));

const hex = (u) => Buffer.from(u).toString('hex');
// WTF-8 / UTF-8 bytes of a JS string; lone surrogates become 3-byte (invalid UTF-8) sequences.
function wtf8(s) {
  const out = [];
  for (let i = 0; i < s.length; i++) {
    let c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) {
      const d = s.charCodeAt(i + 1);
      if (d >= 0xdc00 && d <= 0xdfff) { c = 0x10000 + ((c - 0xd800) << 10) + (d - 0xdc00); i++; }
    }
    if (c < 0x80) out.push(c);
    else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 63));
    else if (c < 0x10000) out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
    else out.push(0xf0 | (c >> 18), 0x80 | ((c >> 12) & 63), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
  }
  return Buffer.from(out).toString('hex');
}

// ---------- strict JSON: oracle runner ----------
function oracle(text, opts) {
  try {
    const v = parseStrictJson(text, opts);
    const depth = opts?.maxDepth;
    const c = jcs(v, depth === undefined ? {} : { maxDepth: depth });
    return { expect: 'accept', canonical: c };
  } catch (e) {
    return { expect: 'reject', ts_error: String(e?.message ?? e).slice(0, 80) };
  }
}
const strictCases = [];
function addStrict(id, covers, text, opts) {
  const o = opts && Object.keys(opts).length ? opts : undefined;
  strictCases.push({ id, covers, input_hex: wtf8(text), ...(o ? { options: o } : {}), ...oracle(text, o) });
}

const nest = (n, open, close, inner = '') => open.repeat(n) + inner + close.repeat(n);

// Curated accepts
for (const [id, t] of [
  ['empty-object', '{}'], ['empty-array', '[]'], ['null', 'null'], ['true', 'true'], ['false', 'false'],
  ['zero', '0'], ['neg-zero', '-0'], ['one', '1'], ['neg-one', '-1'], ['frac', '1.5'], ['exp', '1e2'], ['exp-upper-plus', '1E+2'],
  ['exp-neg', '1e-2'], ['string', '"a"'], ['empty-string', '""'], ['ws-all', ' \t\n\r{ \t\n\r} \t\n\r'],
  ['sorted-keys', '{"b":1,"a":2}'], ['nested', '{"a":{"b":[1,2,{"c":null}]}}'],
  ['escapes', '"\\"\\\\\\/\\b\\f\\n\\r\\t"'], ['nul-escape', '"\\u0000"'], ['unit-sep-escape', '"\\u001f\\u007f"'],
  ['surrogate-pair-escape', '"\\ud83d\\ude00"'], ['surrogate-pair-escape-upper', '"\\uD83D\\uDE00"'], ['raw-emoji', '"😀"'],
  ['raw-bmp-high', '"￿﻿  "'], ['unicode-noncharacter-escape', '"\\ufffe\\uffff"'],
  ['big-int', '123456789012345678901234567890'], ['1e20', '1e20'], ['1e21', '1e21'], ['-1e21', '-1e21'], ['5e-324', '5e-324'],
  ['underflow-to-zero', '1e-400'], ['neg-underflow', '-1e-400'], ['max-double', '1.7976931348623157e308'],
  ['0.1', '0.1'], ['1e-6', '1e-6'], ['1e-7', '1e-7'], ['proto-key', '{"__proto__":1}'], ['constructor-key', '{"constructor":1,"toString":2}'],
  ['numeric-keys', '{"10":1,"9":2,"1":3}'], ['empty-key', '{"":1}'], ['utf16-sort', '{"\\ud83d\\ude00":1,"\\ue000":2,"\\uffff":3,"a":4}'],
  ['astral-vs-bmp-keys', '{"\u{10000}":1,"דּ":2,"￿":3}'],
  ['depth-32-arrays', nest(32, '[', ']')], ['depth-32-objects', nest(32, '{"a":', '}', '1')],
  ['dup-key-different-objects', '{"a":{"x":1},"b":{"x":2}}'], ['dup-key-different-arrays', '[{"a":1},{"a":2}]'],
  ['literal-prefix-tail', '[true,false,null]'], ['long-string', `"${'x'.repeat(5000)}"`],
]) addStrict(id, 'accept', t);

// Curated rejects
for (const [id, t] of [
  ['dup-top', '{"a":1,"a":2}'], ['dup-nested', '{"o":{"a":1,"a":2}}'], ['dup-in-array', '[{"a":1,"a":2}]'], ['dup-proto', '{"__proto__":1,"__proto__":2}'],
  ['dup-escaped-equal', '{"a":1,"\\u0061":2}'], ['dup-after-sort-distance', '{"b":1,"a":2,"b":3}'],
  ['depth-33-arrays', nest(33, '[', ']')], ['depth-33-objects', nest(33, '{"a":', '}', '1')], ['depth-33-unterminated', '['.repeat(33)],
  ['trailing-comma-array', '[1,]'], ['trailing-comma-object', '{"a":1,}'], ['leading-comma', '[,1]'], ['double-comma', '[1,,2]'], ['only-comma-object', '{,}'],
  ['leading-zero', '01'], ['neg-leading-zero', '-01'], ['double-zero', '00'], ['plus-number', '+1'], ['dot-number', '.5'], ['trailing-dot', '1.'],
  ['bare-exp', '1e'], ['exp-sign-only', '1e+'], ['double-minus', '--1'], ['minus-only', '-'], ['minus-letter', '-a'],
  ['NaN', 'NaN'], ['Infinity', 'Infinity'], ['neg-Infinity', '-Infinity'], ['overflow', '1e400'], ['neg-overflow', '-1e400'], ['hex-number', '0x10'],
  ['single-quotes', "'a'"], ['unquoted-key', '{a:1}'], ['numeric-key', '{1:2}'], ['line-comment', '1//x'], ['block-comment', '/*x*/1'],
  ['two-values', '{} {}'], ['value-then-garbage', '{}x'], ['literal-with-tail', 'truee'], ['null-with-tail', 'nulll'], ['truncated-literal', 'tru'], ['truncated-null', 'nul'],
  ['empty', ''], ['whitespace-only', ' \n\t'], ['bom-prefix', '﻿{}'], ['nbsp-ws', ' {}'], ['vtab-ws', '\u000b{}'], ['formfeed-ws', '\u000c{}'], ['ls-ws', ' {}'],
  ['raw-tab-in-string', '"a\tb"'], ['raw-newline-in-string', '"a\nb"'], ['raw-nul-in-string', '"a\u0000b"'], ['raw-us-in-string', '"a\u001fb"'],
  ['bad-escape-x', '"\\x41"'], ['bad-escape-quote', '"\\\'"'], ['bad-escape-a', '"\\a"'], ['bad-escape-U', '"\\U0041"'], ['bad-escape-zero', '"\\0"'],
  ['incomplete-unicode', '"\\u12"'], ['incomplete-unicode-eof', '"\\u12'], ['bad-hex', '"\\u12G4"'], ['bad-hex-space', '"\\u 123"'],
  ['lone-high-escape', '"\\ud800"'], ['lone-low-escape', '"\\udc00"'], ['high-then-bmp-escape', '"\\ud800\\u0041"'], ['high-then-char', '"\\ud800x"'],
  ['high-then-high', '"\\ud800\\ud800"'], ['low-then-high', '"\\udc00\\ud800"'], ['high-eof', '"\\ud800'], ['high-at-end', '"\\ud83d"'],
  ['raw-lone-high-wtf8', '"\ud800"'], ['raw-lone-low-wtf8', '"\udc00"'], ['raw-high-then-ascii-wtf8', '"\ud800a"'],
  ['unterminated-string', '"abc'], ['unterminated-escape', '"abc\\'], ['unterminated-object', '{"a":1'], ['unterminated-array', '[1'], ['unterminated-object-key', '{"a'],
  ['missing-colon', '{"a" 1}'], ['missing-comma-array', '[1 2]'], ['missing-comma-object', '{"a":1 "b":2}'], ['missing-value', '{"a":}'], ['colon-only', '{:}'],
  ['bare-key', '{"a"}'], ['array-closing-brace', '[1}'], ['object-closing-bracket', '{"a":1]'], ['lone-close', ']'], ['lone-open', '['],
  ['undefined', 'undefined'], ['uppercase-literal', 'TRUE'], ['uppercase-null', 'Null'],
]) addStrict(id, 'reject', t);

// Option-driven
addStrict('maxBytes-too-small', 'maxBytes', '[1,2,3]', { maxBytes: 5 });
addStrict('maxBytes-exact', 'maxBytes', '[1,2,3]', { maxBytes: 7 });
addStrict('maxBytes-canonical-shrinks-raw', 'maxBytes', '[ 1 , 2 , 3 ]', { maxBytes: 7 });
addStrict('maxBytes-escape-expands', 'maxBytes', '"\\u0001"', { maxBytes: 7 });
addStrict('maxBytes-escape-expands-over', 'maxBytes', '"\\u0001"', { maxBytes: 7 - 1 });
addStrict('maxBytes-utf8-multibyte', 'maxBytes', '"\\u20ac"', { maxBytes: 5 });
addStrict('maxBytes-utf8-multibyte-over', 'maxBytes', '"\\u20ac"', { maxBytes: 4 });
addStrict('maxBytes-1e20-expands', 'maxBytes', '1e20', { maxBytes: 21 });
addStrict('maxBytes-1e20-expands-over', 'maxBytes', '1e20', { maxBytes: 20 });
addStrict('maxRaw-exact', 'maxRawBytes', '[1,2,3]', { maxRawBytes: 7 });
addStrict('maxRaw-over', 'maxRawBytes', '[1,2,3]', { maxRawBytes: 6 });
addStrict('maxRaw-utf16-units-astral-ok', 'maxRawBytes', '"😀"', { maxRawBytes: 4 });
addStrict('maxRaw-utf16-units-astral-over', 'maxRawBytes', '"😀"', { maxRawBytes: 3 });
addStrict('maxRaw-utf16-units-bmp', 'maxRawBytes', '"€"', { maxRawBytes: 3 });
addStrict('maxRaw-derived-pad-ok', 'maxRawBytes', `[${' '.repeat(4194)}]`, { maxBytes: 100 }); // len 4196 == max(200, 4196)
addStrict('maxRaw-derived-pad-over', 'maxRawBytes', `[${' '.repeat(4195)}]`, { maxBytes: 100 }); // len 4197
addStrict('maxRaw-derived-x2', 'maxRawBytes', `[${' '.repeat(10000)}]`, { maxBytes: 6000 }); // len 10002 <= 12000
addStrict('rejectFloats-1.0', 'rejectFloats', '1.0', { rejectFloats: true });
addStrict('rejectFloats-1e2', 'rejectFloats', '1e2', { rejectFloats: true });
addStrict('rejectFloats-1.5', 'rejectFloats', '1.5', { rejectFloats: true });
addStrict('rejectFloats-nested', 'rejectFloats', '{"a":[1,2.5]}', { rejectFloats: true });
addStrict('rejectFloats-neg-zero', 'rejectFloats', '-0', { rejectFloats: true });
addStrict('rejectFloats-1e-1', 'rejectFloats', '1e-1', { rejectFloats: true });
addStrict('rejectFloats-1e300', 'rejectFloats', '1e300', { rejectFloats: true });
addStrict('rejectFloats-1.0e1', 'rejectFloats', '1.0e1', { rejectFloats: true });
addStrict('rejectFloats-off-1.0', 'rejectFloats', '1.0', { rejectFloats: false });
addStrict('maxDepth-1-array', 'maxDepth', '[]', { maxDepth: 1 });
addStrict('maxDepth-1-nested', 'maxDepth', '[[]]', { maxDepth: 1 });
addStrict('maxDepth-scalar', 'maxDepth', '1', { maxDepth: 1 });
addStrict('maxDepth-2-nested', 'maxDepth', '[[1]]', { maxDepth: 2 });
addStrict('maxDepth-2-too-deep', 'maxDepth', '[[[1]]]', { maxDepth: 2 });
addStrict('maxDepth-40-ok', 'maxDepth', nest(40, '[', ']'), { maxDepth: 40 });
addStrict('maxDepth-0-invalid-option', 'invalid option', '[]', { maxDepth: 0 });
addStrict('maxBytes-0-invalid-option', 'invalid option', '[]', { maxBytes: 0 });
addStrict('maxRawBytes-0-invalid-option', 'invalid option', '[]', { maxRawBytes: 0 });

// Generated random documents (accept/reject decided only by the TS oracle)
const keyPool = ['a', 'b', 'Z', 'z', '0', '10', '9', '', 'é', '€', '', '￿', 'דּ', '😀', '\u{10000}', '\u{10ffff}', '\u001f', '"', '\\', ' ', '__proto__', 'constructor', 'k\u0000'];
const strPool = ['', 'x', 'hello', 'é', '€', '😀', 'a"b', 'a\\b', 'a\nb', '\u0001', '\u007f', ' ', '﻿', '퟿', '\u{10ffff}'];
const numPool = [0, -0, 1, -1, 2, 10, 255, 1e20, 1e21, 123456789, 0.5, 1.5, -2.25, 1e-7, 0.000001, 5e-324, 1.7976931348623157e308, 4.35, 100, 9007199254740991, 9007199254740993, 1e300, 0.1];
function genValue(depth) {
  const r = rnd() % (depth >= 4 ? 5 : 8);
  switch (r) {
    case 0: return null;
    case 1: return rnd() % 2 === 0;
    case 2: return pick(numPool);
    case 3: case 4: return pick(strPool);
    case 5: case 6: { const n = int(0, 4); const a = []; for (let i = 0; i < n; i++) a.push(genValue(depth + 1)); return a; }
    default: { const n = int(0, 4); const o = {}; for (let i = 0; i < n; i++) o[pick(keyPool)] = genValue(depth + 1); return o; }
  }
}
function toText(v) {
  const ws = () => pick(['', '', '', ' ', '\n', '\t', '\r\n']);
  const num = (n) => (Object.is(n, -0) ? pick(['-0', '-0.0', '-0e0']) : pick([String(n), String(n)]));
  if (v === null) return 'null';
  if (typeof v === 'boolean') return String(v);
  if (typeof v === 'number') return num(v);
  if (typeof v === 'string') return JSON.stringify(v);
  if (Array.isArray(v)) return '[' + ws() + v.map(toText).join(ws() + ',' + ws()) + ws() + ']';
  return '{' + ws() + Object.keys(v).map((k) => JSON.stringify(k) + ws() + ':' + ws() + toText(v[k])).join(ws() + ',' + ws()) + ws() + '}';
}
const mutations = [
  (t) => t.slice(0, int(0, t.length)),
  (t) => { const i = int(0, Math.max(0, t.length - 1)); return t.slice(0, i) + t.slice(i + 1); },
  (t) => { const i = int(0, t.length); return t.slice(0, i) + pick(['{', '}', '[', ']', ',', ':', '"', '\\', ' ', '0', '-', 'e', '.', 'x', '\u0000', '\ud800']) + t.slice(i); },
  (t) => { const i = int(0, Math.max(0, t.length - 1)); return t.slice(0, i) + pick(['}', ']', ',', ':', '"', '\\u00', '1', '-', '.', '\u000b', '\ud800']) + t.slice(i + 1); },
  (t) => t + pick([' ', ',', '}', ']', 'x', '0', '\n']),
  (t) => pick(['﻿', ' ', ' ', '{']) + t,
];
const seenText = new Set();
for (let i = 0; i < 220; i++) {
  const t = toText(genValue(0));
  if (seenText.has(t)) continue;
  seenText.add(t);
  addStrict(`gen-valid-${i}`, 'generated', t);
}
for (let i = 0; i < 440; i++) {
  const base = toText(genValue(0));
  const t = pick(mutations)(base);
  if (seenText.has(t)) continue;
  seenText.add(t);
  addStrict(`gen-mutated-${i}`, 'generated', t);
}
// Generated objects with UTF-16-sensitive key sets
for (let i = 0; i < 80; i++) {
  const o = {};
  const n = int(2, 6);
  for (let j = 0; j < n; j++) o[pick(keyPool.slice(0, 20)) + pick(['', '', 'a', '\u{1f600}', ''])] = j;
  addStrict(`gen-keysort-${i}`, 'utf16-key-order', JSON.stringify(o));
}

// ---------- ES6 Number::toString (JCS number serialization) ----------
const numbers = [];
const f64 = new Float64Array(1);
const u64 = new BigUint64Array(f64.buffer);
function addNum(bits) {
  u64[0] = bits;
  const x = f64[0];
  if (!Number.isFinite(x)) return;
  numbers.push({ bits_hex: bits.toString(16).padStart(16, '0'), expect: jcs(x) });
}
const rnd64 = () => (BigInt(rnd()) << 32n) | BigInt(rnd());
for (const b of [0n, 0x8000000000000000n, 1n, 0x8000000000000001n, 0x000fffffffffffffn, 0x0010000000000000n, 0x7fefffffffffffffn, 0xffefffffffffffffn,
  0x3ff0000000000000n, 0xbff0000000000000n, 0x4340000000000000n, 0x4430000000000000n, 0x44b52d02c7e14af6n, 0x444b1ae4d6e2ef50n, 0x3eb0c6f7a0b5ed8dn]) addNum(b);
for (const x of [1e21, 1e21 - 1e5, 9.999999999999999e20, 1e20, 123456789012345680000, 1e-6, 1e-7, 9.99e-7, 0.000001234, 1.5e-7, 123e-9, 1e22, 1e23, 5e-324, 2.5e-324, 4.9e-324, 0.1, 0.2, 0.3, 0.30000000000000004,
  100, 1e2, 1234.5, 2 ** 53, 2 ** 53 + 2, 2 ** 63, 2 ** 64, 2 ** 70, 1 / 3, 2 / 3, 1e100, 1.2345e100, 12345e-10, 4.35, 4.349999999999999, 0.5, 1.25, 1e15, 1e16, 1e17, 123456789012345.6,
  5e-7, 1.7976931348623157e308, 2.2250738585072014e-308, 2.225073858507201e-308]) {
  f64[0] = x; addNum(u64[0]);
  f64[0] = -x; addNum(u64[0]);
  // neighbours (+-1 ulp)
  f64[0] = x; addNum(u64[0] + 1n); addNum(u64[0] - 1n);
}
// ES6 tie-break class: |x| in [2^49, 2^51) with a .25/.75 fraction (V8 picks the even digit; Rust's
// shortest printer rounds ties up). Plus every power of two and of ten (asymmetric rounding interval).
for (let i = 0; i < 160; i++) {
  const lo = 2 ** 49, hi = 2 ** 51;
  const n = Math.floor(lo + (rnd() / 2 ** 32) * (hi - lo));
  for (const f of [0.25, 0.75]) { f64[0] = n + f; addNum(u64[0]); f64[0] = -(n + f); addNum(u64[0]); }
}
for (let e = -1074; e <= 1023; e++) { f64[0] = 2 ** e; addNum(u64[0]); }
for (let e = -323; e <= 308; e++) { f64[0] = Number(`1e${e}`); addNum(u64[0]); }
for (let i = 0; i < 1000; i++) addNum(rnd64());           // random bit patterns (mostly huge/small exponents)
for (let i = 0; i < 300; i++) {                           // moderate magnitudes and integer-valued doubles
  const m = BigInt(int(1, 0x7fffffff)) * BigInt(int(1, 0x7fffffff));
  const e = int(-70, 70);
  f64[0] = Number(m) * 10 ** e; addNum(u64[0]);
  f64[0] = Number(m); addNum(u64[0]);
}

// ---------- base64url / base64 ----------
const b64u = { encode: [], decode: [] };
const b64s = { encode: [], decode: [] };
const patBytes = (n, salt) => Uint8Array.from({ length: n }, (_, i) => (i * 37 + salt * 91 + (i >> 3) * 13) & 0xff);
for (let n = 0; n <= 70; n++) {
  const bytes = patBytes(n, n);
  b64u.encode.push({ bytes_hex: hex(bytes), expect: encodeBase64url(bytes) });
  b64s.encode.push({ bytes_hex: hex(bytes), expect: encodeBase64(bytes) });
}
b64u.encode.push({ bytes_hex: 'fbff', expect: encodeBase64url(Uint8Array.from([0xfb, 0xff])) }); // -_ alphabet
b64u.encode.push({ bytes_hex: 'fbffbe', expect: encodeBase64url(Uint8Array.from([0xfb, 0xff, 0xbe])) });
function addDec(sec, fn, input, maxBytes, covers) {
  const entry = { input, ...(maxBytes === undefined ? {} : { max_bytes: maxBytes }), covers };
  try {
    const out = maxBytes === undefined ? fn(input) : fn(input, maxBytes);
    entry.expect = 'accept'; entry.bytes_hex = hex(out);
  } catch (e) { entry.expect = 'reject'; entry.ts_error = String(e?.message ?? e).slice(0, 60); }
  sec.decode.push(entry);
}
for (let n = 0; n <= 70; n++) {
  const bytes = patBytes(n, n + 1);
  const s = encodeBase64url(bytes);
  addDec(b64u, decodeBase64url, s, undefined, 'valid');
  addDec(b64u, decodeBase64url, s + '=', undefined, 'padding');
  addDec(b64u, decodeBase64url, s + '==', undefined, 'padding');
  if (s.length > 0) {
    addDec(b64u, decodeBase64url, s + ' ', undefined, 'whitespace');
    addDec(b64u, decodeBase64url, s + '\n', undefined, 'trailing newline');
    addDec(b64u, decodeBase64url, ' ' + s, undefined, 'whitespace');
    addDec(b64u, decodeBase64url, s.slice(0, -1), undefined, 'truncated');
    addDec(b64u, decodeBase64url, s.slice(0, 1) + '+' + s.slice(2), undefined, 'std alphabet +');
    addDec(b64u, decodeBase64url, s.slice(0, 1) + '/' + s.slice(2), undefined, 'std alphabet /');
    // flip last char to alter trailing bits (non-canonical when len % 4 is 2 or 3)
    const alpha = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    const last = alpha.indexOf(s[s.length - 1]);
    for (const d of [1, 2, 3, 16]) addDec(b64u, decodeBase64url, s.slice(0, -1) + alpha[(last + d) % 64], undefined, 'last char variant');
  }
}
for (const [s, c] of [['', 'empty'], ['A', 'len%4==1'], ['AAAAA', 'len%4==1'], ['AB', 'trailing bits'], ['AA', 'valid 1 byte'], ['AAA', 'trailing bits'], ['AAA=', 'padding'], ['AA==', 'padding'],
  ['é', 'non-ascii'], ['AA\u0000A', 'nul'], ['AＡAA', 'fullwidth'], ['_-_-', 'url alphabet'], ['+/+/', 'std alphabet'], ['=', 'padding only'], ['====', 'padding only']]) addDec(b64u, decodeBase64url, s, undefined, c);
// maxBytes semantics: pre-allocation length cap = ceil(maxBytes*4/3) and decoded cap
for (const [n, maxBytes] of [[64, 64], [64, 63], [65, 64], [32, 32], [32, 31], [1, 1], [1, 0], [0, 0], [3, 3], [3, 2], [2, 2], [2, 1], [100, 99]]) {
  addDec(b64u, decodeBase64url, encodeBase64url(patBytes(n, 7)), maxBytes, `maxBytes ${maxBytes} len ${n}`);
}
addDec(b64u, decodeBase64url, 'A'.repeat(87), 64, 'length cap before decode');
addDec(b64u, decodeBase64url, 'A'.repeat(86), 64, 'length cap exact');
// padded std base64
for (let n = 0; n <= 40; n++) {
  const bytes = patBytes(n, n + 3);
  const s = encodeBase64(bytes);
  addDec(b64s, decodeBase64, s, undefined, 'valid');
  addDec(b64s, decodeBase64, s.replace(/=+$/, ''), undefined, 'unpadded');
  if (s.length) {
    addDec(b64s, decodeBase64, s + ' ', undefined, 'whitespace');
    addDec(b64s, decodeBase64, s.replace(/\+/g, '-').replace(/\//g, '_'), undefined, 'url alphabet');
    const alpha = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
    const body = s.replace(/=+$/, '');
    const pad = s.slice(body.length);
    const last = alpha.indexOf(body[body.length - 1]);
    for (const d of [1, 2, 16]) addDec(b64s, decodeBase64, body.slice(0, -1) + alpha[(last + d) % 64] + pad, undefined, 'last char variant');
  }
}
for (const [s, c] of [['', 'empty'], ['=', 'pad'], ['====', 'pad'], ['A===', 'pad3'], ['AA=A', 'pad middle'], ['QQ==', 'valid'], ['QR==', 'trailing bits'], ['QUI=', 'valid'], ['QUJ=', 'trailing bits'], ['QUJD', 'valid']]) {
  addDec(b64s, decodeBase64, s, undefined, c);
}
addDec(b64s, decodeBase64, 'QUJD', 3, 'maxBytes exact');
addDec(b64s, decodeBase64, 'QUJD', 2, 'maxBytes over');
addDec(b64s, decodeBase64, 'QUJDRA==', 4, 'maxBytes exact padded');

const out = {
  suite: 'codec-differential',
  version: 1,
  source: {
    generator: 'protocol/test-vectors/crypto/gen/gen-codec-differential.mjs',
    oracle: 'packages/security/src/cryptography/primitives.ts (parseStrictJson, jcs, decodeBase64url, encodeBase64url, decodeBase64, encodeBase64)',
    seed: 20261216,
    note: 'input_hex is the UTF-8 (WTF-8 for lone surrogates, which is invalid UTF-8 by construction) encoding of the JS string given to the oracle.',
  },
  strict_json: strictCases,
  jcs_numbers: numbers,
  base64url: b64u,
  base64_std: b64s,
};
process.stdout.write(JSON.stringify(out) + '\n');
