#!/usr/bin/env node
// Differential vectors for the canonical signed envelope (CR-PROTO-0003), verdicts recorded from the
// CANONICAL TypeScript verifier `verifyProtocolEnvelope`
// (packages/federation/src/protocol/signatures/envelope.ts, the oracle for existing behaviour).
//
//   node protocol/tools/vectorgen/federation/gen-envelope-differential.mjs            # (re)write
//   node protocol/tools/vectorgen/federation/gen-envelope-differential.mjs --check    # drift check
//
// Output: protocol/test-vectors/federation/envelope-differential.json
//   case = { id, covers:[CRP ids], envelope_json | envelope_parts | bytes_hex, now, options:{understood_ext},
//            expect:{ok:true,cid,author,signer_key} | {ok:false,error_code,fields?},
//            portable?:{...}, divergence?:[KD ids], proposed_reason? }
//   `expect` is what TS does and what a Rust verifier in `compat` policy MUST reproduce.
//   `portable` is present only where the spec-strict (`portable`) policy gives a DIFFERENT verdict
//   (KD-01 BOM, KD-07 createdAt grammar, KD-08 seq > 2^53-1); it is computed by an independent
//   predictor in this file, not by TS. `proposed_reason` is a CR-PROTO-0002 section 7 diagnostic slug
//   (Proposed; not produced by TS); a Rust verifier SHOULD report it.
//   Cases the Rust compat policy deliberately does NOT reproduce live in `non_reproducible` (V8
//   legacy Date.parse forms, KD-07); each states the verdict Rust gives instead.
import { Buffer } from 'node:buffer';
import { NOW_MS, assertUtc, emit, enc, hex, isoCompatModel, rfc3339Ok, loadGolden, loadTs, makeRng, oracleDigest, toParts, unhex, utf8Text } from './lib.mjs';

assertUtc();

const { sig, sec } = await loadTs();
const golden = loadGolden();
const rng = makeRng(20261216);
const { pick, int } = rng;

// ---------------------------------------------------------------- keys
const KEYS = {
  root: { seed: unhex(golden.keys.root.seedHex), did: golden.keys.root.did },
  device: { seed: unhex(golden.keys.device.seedHex), did: golden.keys.device.did },
  relay: { seed: unhex(golden.keys.relay.seedHex), did: golden.keys.relay.did },
};
const SEED_BY_DID = new Map(Object.values(KEYS).map((k) => [k.did, k.seed]));
const ROOT = KEYS.root.did;
const DEV = KEYS.device.did;
const RELAY = KEYS.relay.did;

// ---------------------------------------------------------------- base58 (to forge DIDs)
const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
function base58(bytes) {
  let n = 0n;
  for (const b of bytes) n = (n << 8n) | BigInt(b);
  let s = '';
  while (n > 0n) { s = B58[Number(n % 58n)] + s; n /= 58n; }
  for (const b of bytes) { if (b === 0) s = '1' + s; else break; }
  return s;
}
const didOfBytes = (prefix, key) => 'did:key:z' + base58(Uint8Array.from([...prefix, ...key]));

// ---------------------------------------------------------------- envelope construction
const BASE_CREATED = '2026-11-04T10:00:00.000Z';
const base = () => ({
  v: 1,
  type: 'classrup.bazaar.listing/v1',
  author: ROOT,
  createdAt: BASE_CREATED,
  seq: 1,
  prev: null,
  payload: { title: 'Bike', n: 1.5, arr: [1, 'x', null, true] },
  ext: { stream: 'pub' },
});

function signerDidOf(body) {
  const e = body.ext;
  return e && typeof e === 'object' && !Array.isArray(e) && typeof e.signerKey === 'string' ? e.signerKey : body.author;
}

/** cid + sig computed with the TS primitives (NOT signProtocolEnvelope, so malformed bodies can be signed). */
function resign(body, seedOverride) {
  const un = { ...body };
  delete un.cid;
  delete un.sig;
  const seed = seedOverride ?? SEED_BY_DID.get(signerDidOf(un)) ?? KEYS.root.seed;
  let cidBytes;
  try { cidBytes = sec.canonicalizeBytes(un); } catch { return null; }
  const cid = 'sha256-' + sec.sha256Base64url(cidBytes);
  const withCid = { ...un, cid };
  let signBytes;
  try { signBytes = sec.canonicalizeBytes(withCid); } catch { return null; }
  return { ...withCid, sig: sec.encodeBase64url(sec.ed25519Sign(signBytes, seed)) };
}

/** Apply overrides (value `undefined` deletes) and sign. */
function signed(over = {}, seedOverride) {
  const b = base();
  for (const [k, v] of Object.entries(over)) { if (v === undefined) delete b[k]; else b[k] = v; }
  return resign(b, seedOverride);
}
/** Same, but do not sign: members cid/sig only if provided in `over`. */
function unsigned(over = {}) {
  const b = base();
  for (const [k, v] of Object.entries(over)) { if (v === undefined) delete b[k]; else b[k] = v; }
  return b;
}
const wire = (obj, indent = 0) => JSON.stringify(obj, null, indent);

// ---------------------------------------------------------------- portable predictor (independent of TS)
const UTF8_BOM = [0xef, 0xbb, 0xbf];
const NC = 'FEDERATION_ENVELOPE_NOT_CANONICALIZABLE';
function portableOf(bytes, ts) {
  const hasBom = bytes.length >= 3 && UTF8_BOM.every((b, i) => bytes[i] === b);
  if (hasBom) {
    const p = { ok: false, error_code: NC };
    return { p, kd: ['KD-01'] };
  }
  // Steps before VS05 (ext, version) and any NOT_CANONICALIZABLE are identical in both policies.
  if (!ts.ok && (ts.error_code === 'VALIDATION_FAILED' || ts.error_code === 'UNSUPPORTED_SCHEMA_VERSION' || ts.error_code === NC)) return null;
  const text = new TextDecoder().decode(bytes);
  const env = sec.parseStrictJson(text, { maxBytes: 262144, maxDepth: 32, maxRawBytes: 1048576 });
  const kd = [];
  if (typeof env.seq === 'number' && Number.isInteger(env.seq) && env.seq > Number.MAX_SAFE_INTEGER) kd.push('KD-08');
  if (!rfc3339Ok(env.createdAt)) kd.push('KD-07');
  if (kd.length === 0) return null;
  return { p: { ok: false, error_code: NC }, kd };
}

// ---------------------------------------------------------------- cases
const cases = [];
const nonReproducible = [];
const ids = new Set();

function verdictCovers(e) {
  if (e.ok) return ['CRP-ENV-040', 'CRP-ENV-011', 'CRP-ENV-012', 'CRP-ENV-013', 'CRP-SIG-004'];
  switch (e.error_code) {
    case NC: return ['CRP-ENV-040', 'CRP-SER-050'];
    case 'VALIDATION_FAILED': return ['CRP-ENV-040', 'CRP-ENV-036'];
    case 'UNSUPPORTED_SCHEMA_VERSION': return ['CRP-ENV-040', 'CRP-ENV-002'];
    case 'FEDERATION_DID_UNSUPPORTED': return ['CRP-ENV-040', 'CRP-DID-002'];
    case 'FEDERATION_CID_MISMATCH': return ['CRP-ENV-040', 'CRP-ENV-011'];
    case 'FED_SIGNATURE_INVALID': return ['CRP-ENV-040', 'CRP-SIG-002', 'CRP-SIG-003'];
    default: return ['CRP-ENV-040'];
  }
}

function tsVerdict(bytes, understood) {
  const r = sig.verifyProtocolEnvelope(bytes, { understoodExt: understood });
  if (r.ok) return { ok: true, cid: r.value.cid, author: r.value.author, signer_key: r.value.signerKey };
  const e = { ok: false, error_code: r.error.code };
  if (r.error.fields) e.fields = r.error.fields;
  if (r.error.params?.reason) e.reason = r.error.params.reason;
  return e;
}

/**
 * input: string | Uint8Array (wire bytes). opts: {understood, covers, reason}.
 * The TS verdict is recorded as is; async and sync variants must agree (checked).
 */
function add(id, covers, input, opts = {}) {
  if (ids.has(id)) throw new Error('duplicate id ' + id);
  ids.add(id);
  const bytes = typeof input === 'string' ? enc.encode(input) : input;
  const understood = opts.understood ?? [];
  const expect = tsVerdict(bytes, understood);
  if (reachesCreatedAtOnlyInTs(bytes, expect)) {
    ids.delete(id);
    return addNonReproducible(id, covers, bytes, expect, understood);
  }
  const text = utf8Text(bytes);
  const c = { id, covers: [...new Set([...covers, ...verdictCovers(expect)])].sort() };
  const parts = text !== null && text.length > 2048 ? toParts(text) : null;
  if (parts) c.envelope_parts = parts; else if (text !== null) c.envelope_json = text; else c.bytes_hex = hex(bytes);
  c.now = NOW_MS;
  c.options = { understood_ext: understood };
  c.expect = expect;
  if (opts.reason) c.proposed_reason = opts.reason;
  if (opts.portableReason) c.proposed_reason_portable = opts.portableReason;
  const pr = portableOf(bytes, expect);
  if (pr) {
    const same = !expect.ok && expect.error_code === pr.p.error_code;
    if (!same) { c.portable = pr.p; c.divergence = pr.kd; }
  }
  cases.push(c);
}

// ================================================================ A. golden
for (const [name, env] of Object.entries(golden.federationEnvelopes)) {
  add(`golden-${name}-compact`, ['CRP-ENV-011', 'CRP-ENV-012', 'CRP-ENV-014', 'CRP-SER-013'], wire(env));
  add(`golden-${name}-canonical`, ['CRP-ENV-016', 'CRP-SER-013'], sec.jcs(env));
  add(`golden-${name}-pretty`, ['CRP-SER-013'], wire(env, 2));
}
{
  const dev = golden.federationEnvelopes.deviceSigned;
  const shuffled = Object.fromEntries(Object.entries(dev).reverse());
  add('golden-deviceSigned-reordered', ['CRP-ENV-016', 'CRP-SER-013', 'CRP-ENV-014'], wire(shuffled));
}

// ================================================================ B. top-level shape / empty input
const SHAPE_REASON = { 'shape-empty': 'unexpected_eof', 'shape-whitespace-only': 'unexpected_eof', 'shape-array': 'not_an_object', 'shape-string': 'not_an_object', 'shape-number': 'not_an_object', 'shape-null': 'not_an_object', 'shape-true': 'not_an_object', 'shape-nested-array-object': 'not_an_object' };
for (const [id, text] of [
  ['shape-empty', ''], ['shape-whitespace-only', ' \n\t\r'], ['shape-array', '[]'], ['shape-string', '"x"'],
  ['shape-number', '1'], ['shape-null', 'null'], ['shape-true', 'true'], ['shape-empty-object', '{}'],
  ['shape-nested-array-object', '[{}]'],
]) add(id, ['CRP-ENV-001', 'CRP-SER-004'], text, { reason: SHAPE_REASON[id] });

// ================================================================ C. members: missing / wrong type
const FIELDS = ['v', 'type', 'author', 'createdAt', 'seq', 'prev', 'payload', 'ext', 'cid', 'sig'];
const RULE_OF = { v: 'CRP-ENV-002', type: 'CRP-ENV-003', author: 'CRP-ENV-004', createdAt: 'CRP-ENV-005', seq: 'CRP-ENV-006', prev: 'CRP-ENV-007', payload: 'CRP-ENV-008', ext: 'CRP-ENV-009', cid: 'CRP-ENV-011', sig: 'CRP-ENV-013' };
for (const f of FIELDS) {
  // removed before signing (cid/sig cannot be removed before signing: they are derived)
  if (f !== 'cid' && f !== 'sig') {
    const s = signed({ [f]: undefined });
    if (s) add(`member-${f}-absent-signed`, [RULE_OF[f]], wire(s));
  }
  // removed after signing
  const full = signed();
  const cut = { ...full }; delete cut[f];
  add(`member-${f}-absent-postsign`, [RULE_OF[f]], wire(cut));
}
const WRONG = {
  string: 'x', empty: '', number: 7, zero: 0, neg: -1, float: 1.5, bool: true, null: null, array: [], object: {},
};
for (const f of FIELDS) {
  for (const [wn, wv] of Object.entries(WRONG)) {
    if (f !== 'cid' && f !== 'sig') {
      const s = signed({ [f]: wv });
      if (s) add(`member-${f}-type-${wn}-signed`, [RULE_OF[f]], wire(s));
    }
    const post = { ...signed() }; post[f] = wv;
    add(`member-${f}-type-${wn}-postsign`, [RULE_OF[f]], wire(post));
  }
}

// ================================================================ D. v, seq, prev, type, createdAt
for (const [n, v, tok] of [['one-int', 1, null], ['one-dot-zero', 1, '1.0'], ['one-exp', 1, '1e0'], ['one-E', 1, '1E0'], ['ten-e-minus', 1, '10e-1'], ['zero', 0, null], ['two', 2, null], ['neg-one', -1, null], ['half', 0.5, null], ['str-one', '1', null], ['null', null, null], ['true', true, null], ['big', 1e300, null]]) {
  const s = signed({ v });
  if (!s) continue;
  let text = wire(s);
  if (tok) text = text.replace('"v":1', `"v":${tok}`);
  add(`v-${n}`, ['CRP-ENV-002', 'CRP-SER-008'], text);
}
add('v-2-with-bad-ext-reports-validation', ['CRP-ENV-041', 'CRP-ENV-002'], wire(signed({ v: 2, ext: null })));
add('v-2-with-crit-unknown', ['CRP-ENV-041'], wire(signed({ v: 2, ext: { crit: ['x'], x: 1 } })));
const SEQS = [['1', 1], ['2', 2], ['3', 3], ['100', 100], ['0', 0], ['neg1', -1], ['half', 0.5], ['1.5', 1.5], ['2pow31', 2 ** 31], ['safe-max', 2 ** 53 - 1], ['2pow53', 2 ** 53], ['2pow53-plus2', 2 ** 53 + 2], ['1e21', 1e21], ['1e300', 1e300], ['str1', '1'], ['null', null], ['true', true], ['array', [1]], ['object', { a: 1 }]];
for (const [n, q] of SEQS) {
  const s = signed({ seq: q, prev: q === 1 ? null : 'sha256-' + 'B'.repeat(43) });
  if (s) add(`seq-${n}`, ['CRP-ENV-006', ...(typeof q === 'number' && q > 2 ** 53 - 1 ? ['CRP-SER-009'] : [])], wire(s));
}
for (const [n, tok] of [['1.0', '1.0'], ['1e0', '1e0'], ['100e-2', '100e-2'], ['neg-zero', '-0'], ['plus', '+1'], ['leading-zero', '01'], ['trailing-dot', '1.']]) {
  const s = signed({ seq: 1 });
  add(`seq-token-${n}`, ['CRP-ENV-006', 'CRP-SER-008'], wire(s).replace('"seq":1', `"seq":${tok}`));
}
add('seq-1-prev-non-null-verifies', ['CRP-ENV-006', 'CRP-ENV-007'], wire(signed({ seq: 1, prev: 'sha256-' + 'C'.repeat(43) })));
add('seq-2-prev-null-verifies', ['CRP-ENV-006', 'CRP-ENV-007'], wire(signed({ seq: 2, prev: null })));
for (const [n, p] of [['null', null], ['empty', ''], ['cid-shaped', 'sha256-' + 'D'.repeat(43)], ['alpha-hex', 'sha256-' + 'a'.repeat(64)], ['text', 'whatever'], ['unicode', 'é😀'], ['number', 1], ['object', {}]]) {
  const s = signed({ seq: 2, prev: p });
  if (s) add(`prev-${n}`, ['CRP-ENV-007'], wire(s));
}
add('prev-absent-signed', ['CRP-ENV-007'], wire(signed({ prev: undefined })));
for (const [n, t] of [['classrup', 'classrup.bazaar.listing/v1'], ['unregistered', 'x'], ['empty', ''], ['unicode', 'é/v1'], ['space', ' '], ['long', 'classrup.' + 'a'.repeat(2000) + '/v9'], ['alpha-grammar-violation', 'Classrup.Bad/v2']]) {
  add(`type-${n}`, ['CRP-ENV-003', 'CRP-VER-003'], wire(signed({ type: t })));
}

// createdAt grammar (KD-07). `repro` false => V8 legacy Date.parse form that Rust compat does not model.
const CREATED = [
  ['canonical-ms-utc', '2026-11-04T10:00:00.000Z', true],
  ['no-fraction', '2026-11-04T10:00:00Z', true],
  ['one-digit-fraction', '2026-11-04T10:00:00.5Z', true],
  ['seven-digit-fraction', '2026-11-04T10:00:00.1234567Z', true],
  ['offset-plus', '2026-11-04T10:00:00+02:00', true],
  ['offset-minus', '2026-11-04T10:00:00-05:30', true],
  ['offset-max', '2026-11-04T10:00:00+23:59', true],
  ['offset-24', '2026-11-04T10:00:00+24:00', true],
  ['offset-minute-60', '2026-11-04T10:00:00+01:60', true],
  ['offset-no-colon', '2026-11-04T10:00:00+0200', true],
  ['offset-hour-only', '2026-11-04T10:00:00+02', true],
  ['offset-minus-zero', '2026-11-04T10:00:00-00:00', true],
  ['date-only', '2026-11-04', true],
  ['year-month', '2026-11', true],
  ['year-only', '2026', true],
  ['minute-precision-z', '2026-11-04T10:00Z', true],
  ['no-offset', '2026-11-04T10:00:00', true],
  ['no-offset-fraction', '2026-11-04T10:00:00.5', true],
  ['hour-only', '2026-11-04T10', true],
  ['feb-30', '2026-02-30T00:00:00Z', true],
  ['feb-31', '2026-02-31T00:00:00Z', true],
  ['apr-31', '2026-04-31T00:00:00Z', true],
  ['feb-29-nonleap', '2026-02-29T00:00:00Z', true],
  ['feb-29-leap', '2024-02-29T00:00:00Z', true],
  ['day-00', '2026-01-00T00:00:00Z', true],
  ['day-32', '2026-01-32T00:00:00Z', true],
  ['month-00', '2026-00-01T00:00:00Z', true],
  ['month-13', '2026-13-01T00:00:00Z', true],
  ['hour-24-zero', '2026-11-04T24:00:00Z', true],
  ['hour-24-nonzero', '2026-11-04T24:00:01Z', true],
  ['hour-25', '2026-11-04T25:00:00Z', true],
  ['minute-60', '2026-11-04T23:60:00Z', true],
  ['second-60-leap', '2026-11-04T23:59:60Z', true],
  ['second-61', '2026-11-04T23:59:61Z', true],
  ['year-0000', '0000-01-01T00:00:00Z', true],
  ['year-9999', '9999-12-31T23:59:59.999Z', true],
  ['year-5-digits', '12026-11-04T10:00:00Z', false],
  ['expanded-year-plus', '+002026-11-04T10:00:00Z', true],
  ['expanded-year-minus', '-000001-01-01T00:00:00Z', true],
  ['expanded-year-minus-zero', '-000000-01-01T00:00:00Z', true],
  ['expanded-year-max', '+275760-09-13T00:00:00.000Z', true],
  ['expanded-year-max-plus-1ms', '+275760-09-13T00:00:00.001Z', true],
  ['expanded-year-min', '-271821-04-20T00:00:00.000Z', true],
  ['expanded-year-min-minus-1ms', '-271821-04-19T23:59:59.999Z', true],
  ['expanded-year-max-offset-pushes-out', '+275760-09-13T00:00:00.000-01:00', true],
  ['expanded-year-max-offset-pulls-in', '+275760-09-13T00:00:00.000+01:00', true],
  ['lowercase-t-z', '2026-11-04t10:00:00z', false],
  ['space-separator', '2026-11-04 10:00:00', false],
  ['space-separator-z', '2026-11-04 10:00:00Z', false],
  ['comma-fraction', '2026-11-04T10:00:00,5Z', true],
  ['empty-fraction', '2026-11-04T10:00:00.Z', true],
  ['leading-space', ' 2026-11-04T10:00:00Z', true],
  ['trailing-space', '2026-11-04T10:00:00Z ', true],
  ['space-before-z', '2026-11-04T10:00:00 Z', true],
  ['trailing-newline', '2026-11-04T10:00:00Z\n', true],
  ['one-digit-hour', '2026-11-04T1:00:00Z', true],
  ['one-digit-minute', '2026-11-04T10:0:00Z', true],
  ['one-digit-month-day', '2026-1-4', false],
  ['basic-format', '20261104T100000Z', true],
  ['five-digit-year', '10000-01-01T00:00:00Z', true],
  ['month-name', 'Nov 4 2026', false],
  ['month-name-time', 'Nov 4 2026 10:00:00 GMT', false],
  ['rfc-2822', 'Wed, 04 Nov 2026 10:00:00 GMT', false],
  ['us-slash', '11/04/2026', false],
  ['digit-only-1', '1', false],
  ['digit-only-2026', '2026', true],
  ['epoch-millis-text', '1793786400000', false],
  ['x', 'x', true],
  ['junk', 'junk', true],
  ['empty', '', true],
  ['space', ' ', true],
  ['nul-char', '2026-11-04T10:00:00Z\u0000', true],
  ['unicode-digits', '２０２６-11-04T10:00:00Z', true],
  ['cid-lookalike', 'sha256-' + 'A'.repeat(43), true],
];
for (const [n, v, repro] of CREATED) {
  const s = signed({ createdAt: v });
  if (!s) continue;
  const text = wire(s);
  add(`created-${n}`, ['CRP-ENV-005'], text);
}

/**
 * True when TS got past VS05 on a `createdAt` that only V8's legacy `Date.parse` accepts: the Rust
 * policies (both) reject it at VS05 with NOT_CANONICALIZABLE (KD-07; model in lib.mjs `isoCompatModel`).
 */
function reachesCreatedAtOnlyInTs(bytes, ts) {
  if (!ts.ok && (ts.error_code === NC || ts.error_code === 'VALIDATION_FAILED' || ts.error_code === 'UNSUPPORTED_SCHEMA_VERSION')) return false;
  const env = parseEnvelope(bytes);
  return env !== null && typeof env.createdAt === 'string' && !isoCompatModel(env.createdAt);
}
function parseEnvelope(bytes) {
  let b = bytes;
  if (b.length >= 3 && b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf) b = b.slice(3);
  try { return sec.parseStrictJson(new TextDecoder('utf-8', { fatal: true }).decode(b), { maxBytes: 262144, maxDepth: 32, maxRawBytes: 1048576 }); } catch { return null; }
}

/** TS verdict recorded as `expect`; `rust` is the verdict the Rust verifier gives in BOTH policies. */
function addNonReproducible(id, covers, bytes, expect, understood = [], extra = null) {
  const text = utf8Text(bytes);
  const c = { id, covers: [...new Set([...covers, 'CRP-ENV-005'])].sort() };
  const parts = text !== null && text.length > 2048 ? toParts(text) : null;
  if (parts) c.envelope_parts = parts; else if (text !== null) c.envelope_json = text; else c.bytes_hex = hex(bytes);
  c.now = NOW_MS;
  c.options = { understood_ext: understood };
  c.expect = expect;
  c.rust = extra?.rust ?? { ok: false, error_code: NC };
  c.divergence = extra?.divergence ?? ['KD-07'];
  c.rust_basis = extra?.rust_basis ?? 'createdAt is a V8 legacy Date.parse form outside the ES5 ISO profile the Rust compat policy implements (CRP-ENV-005)';
  nonReproducible.push(c);
}

// ================================================================ E. author / did / signerKey
const rootKey = sec.publicKeyFromDid(ROOT);
const SMALL_ORDER = [
  '0100000000000000000000000000000000000000000000000000000000000000',
  'ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f',
  '0000000000000000000000000000000000000000000000000000000000000080',
  '0000000000000000000000000000000000000000000000000000000000000000',
  'c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a',
  'c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac03fa',
  '26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05',
  '26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc85',
];
const BAD_DIDS = [
  ['empty', ''],
  ['prefix-only', 'did:key:'],
  ['z-only', 'did:key:z'],
  ['mk-only', 'did:key:z6Mk'],
  ['did-web', 'did:web:example.com'],
  ['uppercase-scheme', 'DID:key:' + ROOT.slice(8)],
  ['multibase-not-z', 'did:key:f' + ROOT.slice(9)],
  ['fragment', ROOT + '#' + ROOT.slice(8)],
  ['query', ROOT + '?x=1'],
  ['trailing-space', ROOT + ' '],
  ['leading-space', ' ' + ROOT],
  ['trailing-newline', ROOT + '\n'],
  ['truncated', ROOT.slice(0, -1)],
  ['extended', ROOT + '1'],
  ['invalid-base58-zero', ROOT.slice(0, 20) + '0' + ROOT.slice(21)],
  ['invalid-base58-O', ROOT.slice(0, 20) + 'O' + ROOT.slice(21)],
  ['invalid-base58-I', ROOT.slice(0, 20) + 'I' + ROOT.slice(21)],
  ['invalid-base58-l', ROOT.slice(0, 20) + 'l' + ROOT.slice(21)],
  ['changed-char', ROOT.slice(0, 20) + (ROOT[20] === 'a' ? 'b' : 'a') + ROOT.slice(21)],
  ['secp256k1-multicodec', didOfBytes([0xe7, 0x01], rootKey)],
  ['p256-multicodec', didOfBytes([0x80, 0x24], rootKey)],
  ['ed25519-wrong-varint', didOfBytes([0xed, 0x02], rootKey)],
  ['no-multicodec', didOfBytes([], rootKey)],
  ['31-byte-key', didOfBytes([0xed, 0x01], rootKey.slice(0, 31))],
  ['33-byte-key', didOfBytes([0xed, 0x01], Uint8Array.from([...rootKey, 7]))],
  ['unicode', 'did:key:z6Mk😀'],
];
for (const [n, d] of BAD_DIDS) {
  add(`author-${n}`, ['CRP-ENV-004', 'CRP-DID-002'], wire(signed({ author: d }, KEYS.root.seed)));
  add(`signerKey-${n}`, ['CRP-ENV-014', 'CRP-DID-002'], wire(signed({ ext: { stream: 'pub', signerKey: d } }, KEYS.root.seed)));
}
add('author-device-did-self-signed', ['CRP-ENV-004'], wire(signed({ author: DEV }, KEYS.device.seed)));
add('author-device-did-signed-by-root', ['CRP-ENV-004', 'CRP-SIG-001'], wire(signed({ author: DEV }, KEYS.root.seed)));
add('signerKey-device-valid', ['CRP-ENV-014'], wire(signed({ ext: { stream: 'pub', signerKey: DEV } })));
add('signerKey-device-signed-by-author-key', ['CRP-ENV-014'], wire(signed({ ext: { stream: 'pub', signerKey: DEV } }, KEYS.root.seed)));
add('signerKey-equals-author', ['CRP-ENV-014'], wire(signed({ ext: { stream: 'pub', signerKey: ROOT } })));
add('signerKey-relay-signs-for-root-author', ['CRP-ENV-014', 'CRP-ENV-015'], wire(signed({ ext: { stream: 'pub', signerKey: RELAY } })));
for (const [n, v] of [['null', null], ['number', 5], ['bool', true], ['array', [ROOT]], ['object', { id: ROOT }], ['empty-string', '']]) {
  add(`signerKey-type-${n}`, ['CRP-ENV-014'], wire(signed({ ext: { stream: 'pub', signerKey: v } })));
}
// small-order / non-canonical public keys with the classic forgery sig (R = A, S = 0)
for (const [i, kh] of SMALL_ORDER.entries()) {
  const key = unhex(kh);
  const did = didOfBytes([0xed, 0x01], key);
  const un = { ...unsigned({ author: did }), };
  const cidBytes = sec.canonicalizeBytes(un);
  const cid = 'sha256-' + sec.sha256Base64url(cidBytes);
  const sigBytes = new Uint8Array(64);
  sigBytes.set(key, 0);
  const env = { ...un, cid, sig: sec.encodeBase64url(sigBytes) };
  add(`author-small-order-${i}-forged-sig`, ['CRP-SIG-003', 'CRP-SIG-005', 'CRP-SIG-006'], wire(env));
}
{
  // y >= p non-canonical encodings and an off-curve key
  for (const [n, kh] of [['non-canonical-y-p', 'edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f'], ['non-canonical-y-p-plus-1', 'eeffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f'], ['not-on-curve', '0200000000000000000000000000000000000000000000000000000000000000'], ['all-ff', 'ff'.repeat(32)]]) {
    const did = didOfBytes([0xed, 0x01], unhex(kh));
    const full = signed({ author: did }, KEYS.root.seed);
    add(`author-key-${n}`, ['CRP-DID-003', 'CRP-SIG-003'], wire(full));
  }
  // mixed-order key from the TS suite (T23)
  const mixed = unhex('b502ff3d92e31d8190b4aa4ea0414005167fad089c4de9dac8a2fc850fed4f58');
  add('author-mixed-order-key', ['CRP-SIG-003', 'CRP-SIG-006'], wire(signed({ author: didOfBytes([0xed, 0x01], mixed) }, KEYS.root.seed)));
}

// ================================================================ F. ext and crit
const extCase = (id, ext, understood = [], covers = ['CRP-ENV-030']) => add(id, covers, wire(signed({ ext })), { understood });
for (const [n, v] of [['null', null], ['array', []], ['array-nonempty', [1]], ['string', 'x'], ['number', 1], ['bool', false]]) extCase(`ext-type-${n}`, v, [], ['CRP-ENV-009', 'CRP-ENV-030']);
add('ext-absent', ['CRP-ENV-009'], wire(signed({ ext: undefined })));
extCase('ext-empty-object', {}, [], ['CRP-ENV-009']);
extCase('ext-unregistered-members-preserved', { audience: 'public', x: { y: [1, 2, { z: null }] }, '😀': 1 }, [], ['CRP-ENV-035']);
extCase('ext-stream-wrong-type-accepted', { stream: 5, audience: [] }, [], ['CRP-ENV-032']);
const critDefs = [
  ['crit-valid-understood', { stream: 'pub', crit: ['stream'] }, ['stream']],
  ['crit-valid-not-understood', { stream: 'pub', crit: ['stream'] }, []],
  ['crit-empty-array', { crit: [] }, []],
  ['crit-not-array-string', { crit: 'stream', stream: 'pub' }, ['stream']],
  ['crit-not-array-object', { crit: { a: 1 } }, []],
  ['crit-null', { crit: null }, []],
  ['crit-number', { crit: 5 }, []],
  ['crit-duplicate', { stream: 'pub', crit: ['stream', 'stream'] }, ['stream']],
  ['crit-duplicate-not-understood', { stream: 'pub', crit: ['stream', 'stream'] }, []],
  ['crit-empty-member', { crit: [''] }, ['']],
  ['crit-non-string-member', { crit: [1] }, []],
  ['crit-null-member', { crit: [null] }, []],
  ['crit-missing-target', { crit: ['nope'] }, ['nope']],
  ['crit-missing-target-not-understood', { crit: ['nope'] }, []],
  ['crit-signerKey-empty-understood', { signerKey: DEV, crit: ['signerKey'] }, []],
  ['crit-signerKey-understood', { signerKey: DEV, crit: ['signerKey'] }, ['signerKey']],
  ['crit-crit-itself', { crit: ['crit'] }, []],
  ['crit-crit-itself-understood', { crit: ['crit'] }, ['crit']],
  ['crit-order-first-failure-decides-1', { a: 1, crit: ['a', 'zz', ''] }, ['a']],
  ['crit-order-first-failure-decides-2', { a: 1, crit: ['', 'zz', 'a'] }, ['a']],
  ['crit-order-unknown-before-duplicate', { a: 1, crit: ['a', 'a'] }, []],
  ['crit-order-invalid-before-missing', { a: 1, crit: [1, 'nope'] }, []],
  ['crit-proto', { __proto__: 1, crit: ['__proto__'] }, []],
];
for (const [n, ext, und] of critDefs) {
  // `__proto__` must be an own key on the wire
  const body = n === 'crit-proto' ? signed({ ext: Object.defineProperty({ crit: ['__proto__'] }, '__proto__', { value: 1, enumerable: true }) }) : signed({ ext });
  add(`ext-${n}`, ['CRP-ENV-033', 'CRP-ENV-034', 'CRP-ENV-036'], wire(body), { understood: und });
}
for (const len of [1, 15, 16, 17, 18, 32]) {
  const ext = { crit: Array.from({ length: len }, (_, i) => `m${i}`), ...Object.fromEntries(Array.from({ length: len }, (_, i) => [`m${i}`, i])) };
  add(`ext-crit-len-${len}`, ['CRP-ENV-033', 'CRP-LIM-005'], wire(signed({ ext })), { understood: Array.from({ length: len }, (_, i) => `m${i}`) });
}
// ext canonical size boundary: 4096 accepted, 4097 rejected
function extWithSize(target) {
  let n = target;
  for (let i = 0; i < 4; i++) {
    const len = sec.canonicalizeBytes({ stream: 'pub', pad: 'x'.repeat(n) }).length;
    n += target - len;
  }
  return { stream: 'pub', pad: 'x'.repeat(n) };
}
for (const t of [4095, 4096, 4097, 4098]) {
  const ext = extWithSize(t);
  if (sec.canonicalizeBytes(ext).length !== t) throw new Error('ext size construction failed ' + t);
  add(`ext-size-${t}`, ['CRP-ENV-031', 'CRP-LIM-004'], wire(signed({ ext })));
}
{
  // multi-byte content makes bytes != chars: size is measured in canonical UTF-8 bytes
  const ext = { stream: 'pub', pad: 'é'.repeat(2030) };
  add('ext-size-utf8-bytes-not-chars', ['CRP-ENV-031'], wire(signed({ ext })));
}
add('ext-deep-nesting-in-limit', ['CRP-ENV-030', 'CRP-LIM-003'], wire(signed({ ext: { a: nest(29) } })));
function nest(n) { let v = []; for (let i = 0; i < n; i++) v = [v]; return v; }

// ================================================================ G. cid and sig
const goodSigned = signed();
const mut = (s, k, f) => ({ ...s, [k]: f(s[k]) });
const CIDV = [
  ['absent', undefined], ['number', 5], ['null', null], ['empty', ''], ['prefix-only', 'sha256-'],
  ['wrong-prefix', 'sha512-' + 'A'.repeat(43)], ['uppercase-prefix', 'SHA256-' + 'A'.repeat(43)],
  ['hex-alpha-form', 'sha256-' + 'a'.repeat(64)], ['short-42', 'sha256-' + 'A'.repeat(42)], ['long-44', 'sha256-' + 'A'.repeat(44)],
  ['std-alphabet-plus', 'sha256-' + '+'.repeat(43)], ['std-alphabet-slash', 'sha256-' + '/'.repeat(43)], ['padded', 'sha256-' + 'A'.repeat(42) + '='],
  ['trailing-newline', goodSigned.cid + '\n'], ['trailing-space', goodSigned.cid + ' '], ['leading-space', ' ' + goodSigned.cid],
  ['unicode-43', 'sha256-' + 'é'.repeat(43)], ['well-shaped-wrong', 'sha256-' + 'A'.repeat(43)],
  ['last-char-changed', goodSigned.cid.slice(0, -1) + (goodSigned.cid.endsWith('A') ? 'E' : 'A')],
  ['non-canonical-tail', goodSigned.cid.slice(0, -1) + (['A', 'E', 'I', 'M', 'Q', 'U', 'Y', 'c', 'g', 'k', 'o', 's', 'w', '0', '4', '8'].includes(goodSigned.cid.slice(-1)) ? 'B' : 'A')],
];
for (const [n, v] of CIDV) {
  const e = { ...goodSigned };
  if (v === undefined) delete e.cid; else e.cid = v;
  add(`cid-${n}`, ['CRP-ENV-011', 'CRP-ENV-041'], wire(e));
}
{
  // tampered body with stale cid, tampered cid with a still-valid-looking sig, both absent
  add('cid-stale-after-payload-tamper', ['CRP-ENV-011', 'CRP-ENV-041'], wire({ ...goodSigned, payload: { title: 'Other' } }));
  const noBoth = { ...goodSigned }; delete noBoth.cid; delete noBoth.sig;
  add('cid-and-sig-both-absent', ['CRP-ENV-041'], wire(noBoth));
  const noSigOnly = { ...goodSigned }; delete noSigOnly.sig;
  add('sig-absent-with-cid', ['CRP-ENV-013', 'CRP-ENV-041'], wire(noSigOnly));
}
const sigBytes0 = sec.decodeBase64url(goodSigned.sig, 64);
const L = 2n ** 252n + 27742317777372353535851937790883648493n;
const leBig = (u) => u.reduceRight((acc, b) => (acc << 8n) | BigInt(b), 0n);
const bigLe = (n, len) => { const o = new Uint8Array(len); for (let i = 0; i < len; i++) { o[i] = Number(n & 0xffn); n >>= 8n; } return o; };
const sigVariants = [];
{
  const flip = (i, bit) => { const b = Uint8Array.from(sigBytes0); b[i] ^= 1 << bit; return b; };
  sigVariants.push(['flip-first-bit', sec.encodeBase64url(flip(0, 0))]);
  sigVariants.push(['flip-last-bit', sec.encodeBase64url(flip(63, 0))]);
  sigVariants.push(['flip-s-high-bit', sec.encodeBase64url(flip(63, 7))]);
  sigVariants.push(['flip-middle', sec.encodeBase64url(flip(31, 3))]);
  sigVariants.push(['all-zero', sec.encodeBase64url(new Uint8Array(64))]);
  sigVariants.push(['all-ff', sec.encodeBase64url(new Uint8Array(64).fill(255))]);
  const S = leBig(sigBytes0.slice(32));
  const mall = Uint8Array.from(sigBytes0); mall.set(bigLe(S + L, 32), 32);
  sigVariants.push(['s-plus-l-malleated', sec.encodeBase64url(mall)]);
  const sEqL = Uint8Array.from(sigBytes0); sEqL.set(bigLe(L, 32), 32);
  sigVariants.push(['s-equals-l', sec.encodeBase64url(sEqL)]);
  sigVariants.push(['bytes-63', sec.encodeBase64url(sigBytes0.slice(0, 63))]);
  sigVariants.push(['bytes-65', sec.encodeBase64url(Uint8Array.from([...sigBytes0, 0]))]);
  sigVariants.push(['bytes-0', '']);
  sigVariants.push(['bytes-32', sec.encodeBase64url(sigBytes0.slice(0, 32))]);
  sigVariants.push(['padded-88', goodSigned.sig + '==']);
  sigVariants.push(['standard-alphabet', goodSigned.sig.replace(/-/g, '+').replace(/_/g, '/') + (goodSigned.sig.includes('-') || goodSigned.sig.includes('_') ? '' : '+')]);
  sigVariants.push(['non-canonical-tail', goodSigned.sig.slice(0, -1) + (goodSigned.sig.slice(-1) === 'g' ? 'h' : 'h')]);
  sigVariants.push(['len-85', goodSigned.sig.slice(0, 85)]);
  sigVariants.push(['len-87', goodSigned.sig + 'A']);
  sigVariants.push(['trailing-newline', goodSigned.sig + '\n']);
  sigVariants.push(['leading-space', ' ' + goodSigned.sig]);
  sigVariants.push(['other-key-valid-sig', signed({}, KEYS.device.seed).sig]);
  sigVariants.push(['hex-encoded', hex(sigBytes0)]);
  sigVariants.push(['valid-for-other-message', signed({ seq: 2, prev: 'sha256-' + 'B'.repeat(43) }).sig]);
}
for (const [n, v] of sigVariants) add(`sig-${n}`, ['CRP-SIG-002', 'CRP-SIG-003'], wire({ ...goodSigned, sig: v }));
for (const [n, v] of [['number', 5], ['null', null], ['array', [goodSigned.sig]], ['object', { a: 1 }], ['bool', true]]) add(`sig-type-${n}`, ['CRP-SIG-002'], wire({ ...goodSigned, sig: v }));

// ================================================================ H. unknown members, order, whitespace, tamper
add('unknown-top-level-member-signed', ['CRP-ENV-010'], wire(signed({ extra: { a: 1 } })));
add('unknown-top-level-member-added-after-sign', ['CRP-ENV-010', 'CRP-ENV-011'], wire({ ...goodSigned, extra: 1 }));
add('unknown-top-level-member-removed-after-sign', ['CRP-ENV-010', 'CRP-ENV-011'], (() => { const s = signed({ extra: 1 }); delete s.extra; return wire(s); })());
add('unknown-members-sorting-between-standard', ['CRP-ENV-010', 'CRP-ENV-012'], wire(signed({ aa: 1, 'a': 2, 'b': 3, 'cz': 4, 'zz': 5, 'Author': 6, '': 7, '😀': 8, '￿': 9 })));
add('unknown-member-named-like-sig-variant', ['CRP-ENV-010'], wire(signed({ Sig: 1, CID: 2, sigs: 3 })));
add('unknown-member-sorts-before-author', ['CRP-ENV-012', 'CRP-ENV-016'], wire(signed({ Zeta: 1, '0': 2 })));
// TS quirk (TS-PROTO-01): the verifier copies top-level members with `unsignedBody[k] = envObj[k]`, so a
// top-level `__proto__` member is dropped (scalar) or becomes the prototype (object/array) instead of being an
// ordinary member (CRP-SER-006). Appended after signing it is neither covered by cid/sig nor rejected.
// Rust treats `__proto__` as an ordinary member: cid mismatch when appended, accepted when signed in.
{
  const t = wire(goodSigned);
  const PROTO_BASIS = 'CRP-SER-006: __proto__ is an ordinary member name; it is part of JCS(U) and of the signed bytes';
  for (const [n, v] of [['number', '1'], ['null', 'null'], ['string', '"x"'], ['true', 'true'], ['array', '[1]'], ['object', '{"x":1}']]) {
    const bytes = enc.encode(t.slice(0, -1) + ',"__proto__":' + v + '}');
    addNonReproducible(`proto-top-level-appended-${n}`, ['CRP-SER-006', 'CRP-ENV-010', 'CRP-ENV-011'], bytes, tsVerdict(bytes, []), [], { rust: { ok: false, error_code: 'FEDERATION_CID_MISMATCH' }, divergence: ['TS-PROTO-01'], rust_basis: PROTO_BASIS });
  }
  for (const [n, v] of [['number', 5], ['string', 'x'], ['object', { x: 1 }]]) {
    const body = Object.defineProperty(base(), '__proto__', { value: v, enumerable: true });
    const s2 = resign(body);
    const bytes = enc.encode(JSON.stringify(s2));
    const ts = tsVerdict(bytes, []);
    addNonReproducible(`proto-top-level-signed-${n}`, ['CRP-SER-006', 'CRP-ENV-010', 'CRP-ENV-012'], bytes, ts, [], { rust: { ok: true, cid: s2.cid, author: ROOT, signer_key: ROOT }, divergence: ['TS-PROTO-01'], rust_basis: PROTO_BASIS });
  }
  add('proto-payload-signed', ['CRP-SER-006'], wire(resign(Object.assign(base(), { payload: Object.defineProperty({ a: 1 }, '__proto__', { value: 5, enumerable: true }) }))));
  add('proto-ext-signed', ['CRP-SER-006', 'CRP-ENV-035'], wire(resign(Object.assign(base(), { ext: Object.defineProperty({ stream: 'pub' }, '__proto__', { value: [1], enumerable: true }) }))));
}
for (let i = 0; i < 6; i++) {
  const keys = Object.keys(goodSigned);
  for (let j = keys.length - 1; j > 0; j--) { const k = int(j + 1); [keys[j], keys[k]] = [keys[k], keys[j]]; }
  add(`order-shuffled-${i}`, ['CRP-ENV-016', 'CRP-SER-013'], wire(Object.fromEntries(keys.map((k) => [k, goodSigned[k]])), i % 2 ? 2 : 0));
}
for (const [n, t] of [['leading-ws', ' \n\t\r' + wire(goodSigned)], ['trailing-ws', wire(goodSigned) + ' \n\t\r'], ['nbsp-leading', ' ' + wire(goodSigned)], ['vt-leading', '\u000b' + wire(goodSigned)], ['ff-leading', '\u000c' + wire(goodSigned)], ['ls-leading', ' ' + wire(goodSigned)], ['nul-trailing', wire(goodSigned) + '\u0000'], ['trailing-comma-object', wire(goodSigned).slice(0, -1) + ',}'], ['trailing-token', wire(goodSigned) + '{}'], ['double-document', wire(goodSigned) + wire(goodSigned)], ['comment', '/*x*/' + wire(goodSigned)], ['line-comment', wire(goodSigned) + '//x'], ['single-quotes', wire(goodSigned).replace(/"/g, "'")]]) {
  add(`text-${n}`, ['CRP-SER-004'], t, { reason: ['nbsp-leading', 'vt-leading', 'ff-leading', 'ls-leading', 'comment', 'single-quotes'].includes(n) ? 'unexpected_token' : n === 'trailing-comma-object' ? 'unexpected_token' : ['trailing-token', 'double-document', 'nul-trailing', 'line-comment'].includes(n) ? 'trailing_content' : undefined });
}
for (const f of ['payload', 'author', 'createdAt', 'prev', 'type', 'ext', 'seq']) {
  const t = { ...goodSigned };
  if (f === 'payload') t.payload = { title: 'Bike', n: 1.5000001, arr: [1, 'x', null, true] };
  else if (f === 'author') t.author = DEV;
  else if (f === 'createdAt') t.createdAt = '2026-11-04T10:00:00.001Z';
  else if (f === 'prev') t.prev = 'sha256-' + 'A'.repeat(43);
  else if (f === 'type') t.type = 'classrup.bazaar.listing/v2';
  else if (f === 'ext') t.ext = { stream: 'thr' };
  else if (f === 'seq') t.seq = 2;
  add(`tamper-${f}`, ['CRP-ENV-011', 'CRP-ENV-012', 'CRP-ENV-041'], wire(t));
}

// ================================================================ I. payload shapes, Unicode, numbers
const PAYLOADS = [
  ['absent', undefined], ['null', null], ['zero', 0], ['string', 'p'], ['empty-array', []], ['empty-object', {}],
  ['nested', { a: { b: { c: [1, 2, { d: null }] } } }],
  ['unicode-keys-utf16-order', { '😀': 1, '￿': 2, 'a': 3, 'דּ': 4, '': 5, 'é': 6 }],
  ['control-chars', { s: '\u0000\u0001\u001f\u007f   "\\/' }],
  ['astral', { s: '😀𝄞' }],
  ['numbers-edge', { a: [-0, 0, 1e21, 1e-7, 123456789012345680000, 0.000001, 4.5, 5e-324, 1.7976931348623157e308] }],
  ['big-int-as-number', { n: 9007199254740993 }],
  ['amount-string', { amountMinor: '4500', currency: 'EUR' }],
];
for (const [n, p] of PAYLOADS) add(`payload-${n}`, ['CRP-ENV-008', 'CRP-SER-020', 'CRP-SER-021', 'CRP-SER-022', 'CRP-SER-023'], wire(signed({ payload: p })));
{
  const t = wire(signed({ payload: { n: [1, -0, 1.5, 100, 1e21, 1e-7, 0.000001] } }));
  add('payload-number-tokens-noncanonical', ['CRP-SER-008', 'CRP-SER-013'], t.replace('[1,0,1.5,100,1e+21,1e-7,0.000001]', '[1.0,-0,1.50,100e-0,1E21,1e-7,0.000001]'));
  add('payload-number-overflow-1e400', ['CRP-SER-008'], wire(signed({ payload: { n: 1 } })).replace('"n":1', '"n":1e400'));
  add('payload-number-underflow-1e-400', ['CRP-SER-008'], wire(signed({ payload: { n: 1 } })).replace('"n":1', '"n":1e-400'));
  add('payload-number-leading-zero', ['CRP-SER-004'], wire(signed({ payload: { n: 1 } })).replace('"n":1', '"n":01'), { reason: 'number_grammar' });
  add('payload-number-nan', ['CRP-SER-004'], wire(signed({ payload: { n: 1 } })).replace('"n":1', '"n":NaN'), { reason: 'number_grammar' });
  add('payload-number-plus', ['CRP-SER-004'], wire(signed({ payload: { n: 1 } })).replace('"n":1', '"n":+1'), { reason: 'unexpected_token' });
  add('payload-number-dot5', ['CRP-SER-004'], wire(signed({ payload: { n: 1 } })).replace('"n":1', '"n":.5'), { reason: 'number_grammar' });
  add('payload-number-1dot', ['CRP-SER-004'], wire(signed({ payload: { n: 1 } })).replace('"n":1', '"n":1.'), { reason: 'number_grammar' });
  add('payload-number-hex', ['CRP-SER-004'], wire(signed({ payload: { n: 1 } })).replace('"n":1', '"n":0x1'), { reason: 'unexpected_token' });
}

// ================================================================ J. codec-level wire errors
{
  const t = wire(goodSigned);
  const rawBytes = enc.encode(t);
  const withBytes = (pre, post = new Uint8Array(0)) => Uint8Array.from([...pre, ...rawBytes, ...post]);
  // `reason` = diagnostic slug of the compat (TS) verdict where it is a failure; `portableReason` = of the portable one.
  add('bytes-bom-prefix', ['CRP-SER-002'], withBytes([0xef, 0xbb, 0xbf]), { portableReason: 'bom' });
  add('bytes-double-bom', ['CRP-SER-002'], withBytes([0xef, 0xbb, 0xbf, 0xef, 0xbb, 0xbf]), { reason: 'unexpected_token', portableReason: 'bom' });
  add('bytes-bom-then-ws', ['CRP-SER-002'], withBytes([0xef, 0xbb, 0xbf, 0x20]), { portableReason: 'bom' });
  add('bytes-bom-inside-string', ['CRP-SER-002'], enc.encode(wire(signed({ payload: { s: '﻿x' } }))));
  add('bytes-bom-before-invalid', ['CRP-SER-002'], Uint8Array.from([0xef, 0xbb, 0xbf, 0x7b]), { reason: 'unexpected_eof', portableReason: 'bom' });
  const around = Buffer.from(wire(signed({ payload: { s: 'X' } })));
  const at = around.indexOf('X');
  const splice = (mid) => Uint8Array.from(Buffer.concat([around.subarray(0, at), Buffer.from(mid), around.subarray(at + 1)]));
  add('bytes-latin1-e-acute', ['CRP-SER-001'], splice([0xe9]), { reason: 'invalid_utf8' });
  add('bytes-overlong-slash', ['CRP-SER-001'], splice([0xc0, 0xaf]), { reason: 'invalid_utf8' });
  add('bytes-encoded-surrogate', ['CRP-SER-001'], splice([0xed, 0xa0, 0x80]), { reason: 'invalid_utf8' });
  add('bytes-above-10ffff', ['CRP-SER-001'], splice([0xf4, 0x90, 0x80, 0x80]), { reason: 'invalid_utf8' });
  add('bytes-truncated-multibyte', ['CRP-SER-001'], Uint8Array.from(Buffer.concat([Buffer.from(t), Buffer.from([0xc3])])), { reason: 'invalid_utf8' });
  add('bytes-truncated-envelope', ['CRP-SER-004'], rawBytes.slice(0, rawBytes.length - 1), { reason: 'unexpected_eof' });
  add('bytes-nul-inside-string-raw', ['CRP-SER-004'], splice([0x00]), { reason: 'control_char' });
  add('bytes-tab-inside-string-raw', ['CRP-SER-004'], splice([0x09]), { reason: 'control_char' });
}
{
  const s = signed({ payload: { s: 'X' } });
  const t = wire(s);
  const mk = (rep) => t.replace('X', rep);
  add('escape-lone-high-surrogate', ['CRP-SER-005'], mk('\\ud800'), { reason: 'lone_surrogate' });
  add('escape-lone-low-surrogate', ['CRP-SER-005'], mk('\\udc00'), { reason: 'lone_surrogate' });
  add('escape-high-then-non-low', ['CRP-SER-005'], mk('\\ud800\\u0041'), { reason: 'lone_surrogate' });
  add('escape-surrogate-pair', ['CRP-SER-005'], mk('\\ud83d\\ude00'));
  add('escape-bad-hex', ['CRP-SER-004'], mk('\\u00zz'), { reason: 'invalid_escape' });
  add('escape-short-unicode', ['CRP-SER-004'], mk('\\u00'), { reason: 'invalid_escape' });
  add('escape-unknown', ['CRP-SER-004'], mk('\\x'), { reason: 'invalid_escape' });
  add('escape-solidus', ['CRP-SER-004'], mk('\\/'));
  add('escape-u0000', ['CRP-SER-005'], mk('\\u0000'));
  add('escape-uppercase-hex', ['CRP-SER-004'], mk('\\u00E9'));
  add('escape-unterminated-string', ['CRP-SER-004'], t.slice(0, t.indexOf('X')) + 'abc', { reason: 'unterminated_string' });
}
{
  // duplicate keys at various depths and via escapes (CRP-SER-006)
  const s = wire(signed());
  add('dup-top-level', ['CRP-SER-006'], s.slice(0, -1) + `,"seq":1}`, { reason: 'duplicate_key' });
  add('dup-top-level-escaped', ['CRP-SER-006'], s.slice(0, -1) + `,"s\\u0065q":1}`, { reason: 'duplicate_key' });
  add('dup-in-payload', ['CRP-SER-006'], s.replace('"title":"Bike"', '"title":"Bike","title":"B"'), { reason: 'duplicate_key' });
  add('dup-in-ext', ['CRP-SER-006'], s.replace('"stream":"pub"', '"stream":"pub","stream":"x"'), { reason: 'duplicate_key' });
  add('dup-proto', ['CRP-SER-006'], s.replace('"payload":{', '"payload":{"__proto__":1,"__proto__":2,'), { reason: 'duplicate_key' });
  add('dup-empty-name', ['CRP-SER-006'], s.replace('"payload":{', '"payload":{"":1,"":2,'), { reason: 'duplicate_key' });
  add('dup-differs-only-by-escape-form', ['CRP-SER-006'], s.replace('"payload":{', '"payload":{"a":1,"\\u0061":2,'), { reason: 'duplicate_key' });
  add('dup-nfc-nfd-distinct', ['CRP-SER-006'], s.replace('"payload":{', '"payload":{"é":1,"é":2,'));
}

// ================================================================ K. size, depth, raw-size boundaries
function padPayloadTo(targetCanonical, over = {}) {
  let n = 0;
  for (let i = 0; i < 6; i++) {
    const e = signed({ ...over, payload: { pad: 'x'.repeat(n) } });
    const len = sec.canonicalizeBytes(e).length;
    n += targetCanonical - len;
  }
  const e = signed({ ...over, payload: { pad: 'x'.repeat(n) } });
  if (sec.canonicalizeBytes(e).length !== targetCanonical) throw new Error('size construction failed ' + targetCanonical);
  return e;
}
for (const t of [262143, 262144, 262145]) {
  add(`size-canonical-${t}`, ['CRP-LIM-002', 'CRP-SER-011'], wire(padPayloadTo(t)), { reason: t > 262144 ? 'canonical_too_large' : undefined });
}
{
  // whitespace padding makes raw bytes exceed 262144*... but canonical stay in range
  const base1 = wire(goodSigned);
  const rawLimit = 1048576;
  for (const [n, total] of [['raw-1048575', rawLimit - 1], ['raw-1048576', rawLimit], ['raw-1048577', rawLimit + 1], ['raw-1048578', rawLimit + 2]]) {
    const pad = total - enc.encode(base1).length;
    add(`size-${n}`, ['CRP-LIM-001', 'CRP-SER-003'], base1 + ' '.repeat(pad), { reason: total > rawLimit ? 'raw_too_large' : undefined });
  }
  const oneMb = padPayloadTo(262144);
  const lead = wire(oneMb, 1); // pretty-printed (extra raw bytes), canonical still 262144
  add('size-pretty-printed-canonical-at-limit', ['CRP-LIM-001', 'CRP-LIM-002', 'CRP-SER-013'], lead);
}
for (const total of [30, 31, 32, 33, 34]) {
  // total nesting depth counting the envelope object as depth 1; payload nesting = total-1 arrays
  // Over the limit the TS signer itself refuses (`signed` would yield null), so the over-deep text is
  // the depth-32 envelope with the payload nesting deepened textually; its signature is stale, which
  // does not matter: VS01 (depth) precedes every other step.
  const at32 = wire(signed({ payload: { deep: nest(29) } }));
  const deepen = (n) => at32.replace(JSON.stringify(nest(29)), JSON.stringify(nest(n)));
  const text = total <= 32 ? wire(signed({ payload: { deep: nest(total - 3) } })) : deepen(total - 3);
  if (text === 'null' || text === at32 && total !== 32) throw new Error('depth case not built: ' + total);
  add(`depth-total-${total}`, ['CRP-LIM-003', 'CRP-SER-007'], text, { reason: total > 32 ? 'depth_exceeded' : undefined });
}
{
  const deepText = '['.repeat(100000);
  add('depth-100000-open-brackets', ['CRP-SER-007'], deepText, { reason: 'depth_exceeded' });
  const s = wire(goodSigned);
  add('depth-hostile-payload-100000', ['CRP-SER-007'], s.replace('"payload":{', '"payload":{"a":' + '['.repeat(100000) + ']'.repeat(100000) + ',"b":').replace(/"title":"Bike"/, '"title":1}'), { reason: 'depth_exceeded' });
}
{
  // understood-ext path with large crit and large keys
  add('limits-many-members', ['CRP-LIM-002'], wire(signed(Object.fromEntries(Array.from({ length: 300 }, (_, i) => [`k${String(i).padStart(3, '0')}`, i])))));
}

// ================================================================ L. structured + byte-level fuzz
const valuePool = () => pick([null, true, false, 0, 1, 2, -1, 1.5, 1e300, 2 ** 53, 2 ** 53 + 2, 'x', '', ' ', 'sha256-' + 'A'.repeat(43), '2026-11-04T10:00:00.000Z', '2026-11-04T10:00:00+02:00', '2026-11-04', 'junk', '2026-02-30T00:00:00Z', '2026-11-04T24:00:00Z', [], [1], {}, { a: 1 }, DEV, RELAY, 'did:key:z6Mk', 'did:web:x']);
const extMut = () => pick([
  (e) => ({ ...e, signerKey: DEV }),
  (e) => ({ ...e, signerKey: ROOT }),
  (e) => ({ ...e, signerKey: valuePool() }),
  (e) => ({ ...e, crit: ['stream'] }),
  (e) => ({ ...e, crit: ['nope'] }),
  (e) => ({ ...e, crit: [] }),
  (e) => ({ ...e, crit: ['stream', 'stream'] }),
  (e) => ({ ...e, crit: valuePool() }),
  (e) => ({ ...e, big: 'x'.repeat(pick([4000, 4088, 4090, 4100])) }),
  (e) => ({ ...e, audience: 'public', unknownThing: { z: 1 } }),
  () => valuePool(),
]);
const FUZZ_N = 2300;
for (let i = 0; i < FUZZ_N; i++) {
  const b = base();
  const touched = new Set();
  const nmut = 1 + int(3);
  const doSign = rng.next() < 0.7;
  const understood = rng.next() < 0.3 ? ['stream'] : [];
  for (let m = 0; m < nmut; m++) {
    const kind = rng.next();
    if (kind < 0.35) { const f = pick(FIELDS); b[f] = valuePool(); touched.add(f); }
    else if (kind < 0.5) { const f = pick(FIELDS); delete b[f]; touched.add(f); }
    else if (kind < 0.7) { b.ext = (typeof b.ext === 'object' && b.ext && !Array.isArray(b.ext)) ? extMut()(b.ext) : extMut()({}); touched.add('ext'); }
    else if (kind < 0.8) { b['x' + int(3)] = valuePool(); if (rng.next() < 0.3) b.Aa = 1; touched.add('unknown'); }
    else if (kind < 0.9) { b.seq = pick([1, 2, 3, 0, -1, 1.5, 2 ** 53 - 1, 2 ** 53, 1e21]); b.prev = b.seq === 1 ? null : pick(['sha256-' + 'B'.repeat(43), null, 'x']); touched.add('seq'); touched.add('prev'); }
    else { b.payload = pick([null, 0, 'p', [], {}, { deep: nest(pick([28, 29, 30, 31, 32])) }, { s: '\u0000\u001f\u007f 😀' }, { 'é': 1, '😀': 2, '￿': 3 }]); touched.add('payload'); }
  }
  let obj = b;
  if (doSign) { const r = resign(b); if (r) obj = r; }
  let post = false;
  if (doSign && rng.next() < 0.2) {
    const f = pick(['cid', 'sig', 'payload', 'seq', 'author']);
    if (obj[f] !== undefined) { obj = { ...obj, [f]: typeof obj[f] === 'string' ? obj[f].slice(0, -1) + pick(['A', 'B', '-', '=']) : valuePool() }; post = true; touched.add(f); }
  }
  const keys = Object.keys(obj);
  if (rng.next() < 0.5) for (let j = keys.length - 1; j > 0; j--) { const k = int(j + 1); [keys[j], keys[k]] = [keys[k], keys[j]]; }
  const ordered = {};
  for (const k of keys) ordered[k] = obj[k];
  let text;
  try { text = JSON.stringify(ordered, null, rng.next() < 0.2 ? 2 : 0); } catch { continue; }
  if (text === undefined) continue;
  const tweak = rng.next();
  if (tweak < 0.05) text = text.replace('"v":1', '"v":1.0');
  else if (tweak < 0.08) text += ' ';
  else if (tweak < 0.10) text = '﻿' + text;
  else if (tweak < 0.12) text = text.replace('"seq":1', '"seq":1,"seq":1');
  else if (tweak < 0.14) text = text.replace('"seq":1', '"seq":1E0');
  else if (tweak < 0.16) text = text.replace(/"seq":(\d)/, '"seq":0$1');
  else if (tweak < 0.18) text = ' ' + text;
  const covers = [...touched].map((f) => RULE_OF[f]).filter(Boolean);
  if (text.startsWith('﻿')) {
    add(`fuzz-${String(i).padStart(4, '0')}`, ['CRP-SER-002', ...covers], Uint8Array.from(Buffer.from(text, 'utf8')), { understood });
  } else {
    add(`fuzz-${String(i).padStart(4, '0')}`, covers, text, { understood });
  }
}
{
  const gtext = enc.encode(wire(golden.federationEnvelopes.deviceSigned));
  for (let i = 0; i < 260; i++) {
    const b = Uint8Array.from(gtext);
    const op = rng.next();
    let out;
    if (op < 0.4) { out = Uint8Array.from(b); out[int(b.length)] = int(256); }
    else if (op < 0.6) { const p = int(b.length); out = Uint8Array.from([...b.slice(0, p), ...b.slice(p + 1)]); }
    else if (op < 0.8) { const p = int(b.length); out = Uint8Array.from([...b.slice(0, p), int(256), ...b.slice(p)]); }
    else out = b.slice(0, int(b.length));
    add(`bytes-fuzz-${String(i).padStart(4, '0')}`, ['CRP-SER-012'], out);
  }
}

// ================================================================ output
const codes = {};
for (const c of cases) { const k = c.expect.ok ? 'OK' : c.expect.error_code; codes[k] = (codes[k] || 0) + 1; }
const doc = {
  suite: 'envelope-differential',
  version: 1,
  source: {
    generator: 'protocol/tools/vectorgen/federation/gen-envelope-differential.mjs',
    oracle: 'packages/federation/src/protocol/signatures/envelope.ts verifyProtocolEnvelope (sync); verdict + ext field codes recorded verbatim',
    oracle_sha256: oracleDigest([
      'packages/federation/src/protocol/signatures/envelope.ts',
      'packages/security/src/cryptography/primitives.ts',
    ]),
    keys: 'repo golden seeds (protocol/test-vectors/federation/envelope-golden.json); all keys synthetic',
    now: 'fixed injected clock 2026-11-04T10:00:00.000Z; the signature layer does not read it (CRP-ENV-005)',
    portable_note: '`portable` is present only where the spec-strict policy differs from TS (KD-01, KD-07, KD-08); computed by an independent predictor in the generator',
    verdict_histogram: codes,
  },
  non_reproducible: nonReproducible,
  cases,
};
// serialize() keeps `cases` last and single-line; `non_reproducible` stays in the header block.
emit('envelope-differential.json', doc);
