#!/usr/bin/env node
// Differential vectors for envelope SIGNING (CR-PROTO-0003 section 5), recorded from the canonical
// TypeScript producer `signProtocolEnvelope` (packages/federation/src/protocol/signatures/envelope.ts).
//
//   TZ=UTC node protocol/tools/vectorgen/federation/gen-envelope-sign-differential.mjs            # (re)write
//   TZ=UTC node protocol/tools/vectorgen/federation/gen-envelope-sign-differential.mjs --check    # drift check
//
// Output: protocol/test-vectors/federation/envelope-sign-differential.json
//   case = { id, covers, seed_hex, signer_key?, draft:{type,author,createdAt,seq,prev,payload,ext?},
//            expect:{ok:true,canonical,cid,sig} | {ok:false,error_code,fields?},
//            portable?:{...}, divergence?:[KD ids] }
//   `expect.canonical` is the RFC 8785 text of the signed envelope; Ed25519 signing is deterministic, so a
//   Rust producer MUST reproduce it byte for byte (compat policy). `portable` is present only where the
//   spec-strict policy differs (KD-07 createdAt grammar, KD-10 signing key is not the named key); it is
//   computed by an independent predictor here, not by TS. Cases the Rust producer deliberately does not
//   reproduce live in `non_reproducible` with the verdict Rust gives instead (a `u64` draft `seq` is bounded to
//   2^53-1; V8 legacy createdAt forms are outside the ES5 ISO profile).
import { createHash } from 'node:crypto';
import { NOW_MS, assertUtc, emit, hex, isoCompatModel, loadGolden, loadTs, makeRng, oracleDigest, rfc3339Ok, unhex } from './lib.mjs';

assertUtc();
const { sig, sec } = await loadTs();
const golden = loadGolden();
const { pick, int, next } = makeRng(20261217);

const KEYS = Object.fromEntries(['root', 'device', 'relay'].map((n) => [n, { seed: unhex(golden.keys[n].seedHex), did: golden.keys[n].did }]));
const ROOT = KEYS.root.did;
const DEV = KEYS.device.did;
const RELAY = KEYS.relay.did;
const didOfSeedHex = new Map(Object.values(KEYS).map((k) => [hex(k.seed), k.did]));
const NC = 'FEDERATION_ENVELOPE_NOT_CANONICALIZABLE';
const T0 = '2026-11-04T10:00:00.000Z';

const base = (over = {}) => ({ type: 'classrup.bazaar.listing/v1', author: ROOT, createdAt: T0, seq: 1, prev: null, payload: { title: 'Bike' }, ...over });

const cases = [];
const nonReproducible = [];
const ids = new Set();

function tsSign(c) {
  const draft = { v: 1, ...c.draft };
  const r = sig.signProtocolEnvelope(draft, unhex(c.seed_hex), c.signer_key);
  if (r.ok) {
    const canonical = Buffer.from(sec.canonicalizeBytes(r.value)).toString('utf8');
    return { ok: true, canonical, cid: r.value.cid, sig: r.value.sig };
  }
  const e = { ok: false, error_code: r.error.code };
  if (r.error.fields) e.fields = r.error.fields;
  return e;
}

/** Independent portable predictor: createdAt grammar (KD-07), then signer/key mismatch (KD-10). */
function portableOf(c, ts) {
  const kd = [];
  if (!rfc3339Ok(c.draft.createdAt)) {
    if (ts.ok || ts.error_code !== NC) kd.push('KD-07');
    else return null;
    return { p: { ok: false, error_code: NC }, kd };
  }
  if (!ts.ok) return null;
  const signerDid = didOfSeedHex.get(c.seed_hex);
  const extSigner = c.signer_key ?? c.draft.ext?.signerKey;
  const named = typeof extSigner === 'string' ? extSigner : c.draft.author;
  if (signerDid !== undefined && signerDid !== named) return { p: { ok: false, error_code: 'FED_SIGNATURE_INVALID' }, kd: ['KD-10'] };
  return null;
}

function add(id, covers, seedName, draft, signerKey, opts = {}) {
  if (ids.has(id)) throw new Error('duplicate id ' + id);
  ids.add(id);
  const c = { id, covers: [...new Set(['CRP-ENV-020', 'CRP-ENV-021', ...covers])].sort(), seed_hex: hex(KEYS[seedName].seed) };
  if (signerKey !== undefined) c.signer_key = signerKey;
  c.draft = draft;
  const expect = tsSign(c);
  c.expect = expect;
  const unrepr = opts.rust;
  if (unrepr) {
    nonReproducible.push({ ...c, rust: unrepr.verdict, divergence: unrepr.divergence, rust_basis: unrepr.basis });
    return;
  }
  const pr = portableOf(c, expect);
  if (pr) {
    const same = !expect.ok && expect.error_code === pr.p.error_code;
    if (!same) { c.portable = pr.p; c.divergence = pr.kd; }
  }
  // A V8-legacy createdAt that TS accepts but the Rust ES5-ISO profile does not.
  if (expect.ok && !isoCompatModel(draft.createdAt)) {
    ids.delete(id);
    nonReproducible.push({ ...c, rust: { ok: false, error_code: NC }, divergence: ['KD-07'], rust_basis: 'createdAt is a V8 legacy Date.parse form outside the ES5 ISO profile (CRP-ENV-005)' });
    return;
  }
  cases.push(c);
}

// ---- golden envelopes, re-signed from their drafts
for (const [name, who, viaDevice] of [['rootSigned', 'root', false], ['deviceSigned', 'device', true], ['relaySigned', 'relay', false]]) {
  const e = golden.federationEnvelopes[name];
  const ext = e.ext ? { ...e.ext } : undefined;
  let signerKey;
  if (viaDevice) { signerKey = ext.signerKey; delete ext.signerKey; }
  add(`golden-${name}`, ['CRP-ENV-013'], who, { type: e.type, author: e.author, createdAt: e.createdAt, seq: e.seq, prev: e.prev, payload: e.payload, ...(ext ? { ext } : {}) }, signerKey);
}

// ---- payload variety (cid canonicalization of every JSON type; numbers per RFC 8785 / ECMAScript)
const PAYLOADS = {
  null: null, true: true, false: false, zero: 0, 'neg-zero': -0, one: 1, 'neg-int': -42, half: 1.5, 'tenth-sum': 0.1 + 0.2,
  'exp-small': 1e-7, 'exp-neg-small': -1e-7, 'exp-21': 1e21, 'exp-20': 1e20, 'big-int': 123456789012345680000, 'safe-max': 2 ** 53 - 1,
  'two-53': 2 ** 53, 'min-sub': 5e-324, 'max-dbl': 1.7976931348623157e308, 'e-300': 1e300, pi: Math.PI, 'one-e-6': 0.000001, 'one-e-7': 0.0000001,
  empty: '', 'empty-array': [], 'empty-object': {}, 'nested': { a: [1, [2, [3, { b: null }]]], c: {} },
  'unicode-bmp': 'héllo wörld ✓', 'unicode-astral': '😀 𝄞', 'unicode-combining': 'é', 'ctl-chars': '\u0000\u0001\u001f\u007f\u0080\u009f',
  'ls-ps': '  ', escapes: 'q"b\\s/\b\f\n\r\t', 'surrogate-order-keys': { '😀': 1, '￿': 2, 'a': 3, '': 4, 'é': 5, 'Z': 6, 'z': 7, '10': 8, '9': 9 },
  'proto-key': JSON.parse('{"__proto__":1,"constructor":2,"toString":3}'), 'long-string': 'x'.repeat(5000),
  array: [1, 'a', null, true, [], {}], 'wide-object': Object.fromEntries(Array.from({ length: 200 }, (_, i) => ['k' + i, i])),
};
for (const [n, p] of Object.entries(PAYLOADS)) add(`payload-${n}`, ['CRP-SER-040'], 'root', base({ payload: p }));

// ---- ext, signerKey merge, crit
add('ext-absent', [], 'root', (() => { const d = base(); return d; })());
add('ext-empty', ['CRP-ENV-030'], 'root', base({ ext: {} }));
add('ext-stream', ['CRP-ENV-030'], 'root', base({ ext: { stream: 'pub', audience: 'public' } }));
add('signerkey-param-device', ['CRP-ENV-014', 'CRP-ENV-024'], 'device', base(), DEV);
add('signerkey-param-overwrites-ext', ['CRP-ENV-014'], 'device', base({ ext: { signerKey: RELAY, a: 1 } }), DEV);
add('signerkey-in-ext-only', ['CRP-ENV-014'], 'device', base({ ext: { signerKey: DEV } }));
add('signerkey-in-ext-null', ['CRP-ENV-014'], 'root', base({ ext: { signerKey: null } }));
add('signerkey-in-ext-number', ['CRP-ENV-014'], 'root', base({ ext: { signerKey: 5 } }));
add('signerkey-in-ext-bad-did', ['CRP-ENV-014'], 'root', base({ ext: { signerKey: 'did:web:example.com' } }));
add('signerkey-param-bad-did', ['CRP-ENV-014'], 'root', base(), 'did:key:zQ3shokFTS3brHcDQrn82RUDfCZESWL1ZdCEJwekUkhxkWGXk');
add('signerkey-param-garbage', ['CRP-ENV-014'], 'root', base(), 'nope');
add('signerkey-param-equals-author', ['CRP-ENV-014'], 'root', base(), ROOT);
add('signer-is-not-the-named-key', ['CRP-ENV-024'], 'device', base());
add('signer-is-not-the-named-signer-key', ['CRP-ENV-024'], 'root', base(), DEV);
add('crit-self-understood', ['CRP-ENV-033'], 'root', base({ ext: { flag: true, crit: ['flag'] } }));
add('crit-two', ['CRP-ENV-033'], 'root', base({ ext: { a: 1, b: 2, crit: ['a', 'b'] } }));
add('crit-empty', ['CRP-ENV-033'], 'root', base({ ext: { crit: [] } }));
add('crit-duplicate', ['CRP-ENV-033'], 'root', base({ ext: { a: 1, crit: ['a', 'a'] } }));
add('crit-missing-target', ['CRP-ENV-033'], 'root', base({ ext: { crit: ['ghost'] } }));
add('crit-empty-name', ['CRP-ENV-033'], 'root', base({ ext: { '': 1, crit: [''] } }));
add('crit-not-array', ['CRP-ENV-033'], 'root', base({ ext: { crit: 'a' } }));
add('crit-non-string', ['CRP-ENV-033'], 'root', base({ ext: { a: 1, crit: [1] } }));
add('crit-17', ['CRP-ENV-033'], 'root', base({ ext: { ...Object.fromEntries(Array.from({ length: 17 }, (_, i) => ['m' + i, 1])), crit: Array.from({ length: 17 }, (_, i) => 'm' + i) } }));
add('crit-16', ['CRP-ENV-033'], 'root', base({ ext: { ...Object.fromEntries(Array.from({ length: 16 }, (_, i) => ['m' + i, 1])), crit: Array.from({ length: 16 }, (_, i) => 'm' + i) } }));
for (const n of [4093, 4094, 4095, 4096, 4097]) {
  // JCS(ext) = {"p":"<n-9 a's>"} is n bytes
  add(`ext-size-${n}`, ['CRP-ENV-032'], 'root', base({ ext: { p: 'a'.repeat(n - 8) } }));
}

// ---- draft errors
add('type-empty', ['CRP-ENV-020'], 'root', base({ type: '' }));
for (const s of [0, 1, 2, 2 ** 31, 2 ** 32 + 1, 2 ** 53 - 1]) add(`seq-${s}`, ['CRP-ENV-006'], 'root', base({ seq: s, prev: s > 1 ? 'sha256-' + 'A'.repeat(43) : null }));
add('prev-string', ['CRP-ENV-020'], 'root', base({ seq: 2, prev: 'sha256-' + 'A'.repeat(43) }));
add('prev-arbitrary-text', ['CRP-ENV-020'], 'root', base({ seq: 2, prev: 'not-a-cid' }));
for (const [n, a] of [['empty', ''], ['web', 'did:web:example.com'], ['secp256k1', 'did:key:zQ3shokFTS3brHcDQrn82RUDfCZESWL1ZdCEJwekUkhxkWGXk'], ['upper', ROOT.toUpperCase()], ['trailing-space', ROOT + ' '], ['truncated', ROOT.slice(0, -1)], ['not-did', 'alice']]) {
  add(`author-${n}`, ['CRP-DID-002'], 'root', base({ author: a }));
}
for (const [n, t] of [['empty', ''], ['x', 'x'], ['date-only', '2026-11-04'], ['no-offset', '2026-11-04T10:00:00'], ['offset', '2026-11-04T12:00:00+02:00'], ['neg-offset', '2026-11-04T05:00:00-05:00'], ['frac-1', '2026-11-04T10:00:00.5Z'], ['frac-7', '2026-11-04T10:00:00.1234567Z'], ['no-frac', '2026-11-04T10:00:00Z'], ['year-month', '2026-11'], ['year-only', '2026'], ['expanded-year', '+002026-11-04T10:00:00.000Z'], ['lowercase-t-z', '2026-11-04t10:00:00z'], ['hour-24', '2026-11-04T24:00:00.000Z'], ['hour-25', '2026-11-04T25:00:00.000Z'], ['month-13', '2026-13-04T10:00:00.000Z'], ['feb-31', '2026-02-31T10:00:00.000Z'], ['leap-second', '2026-11-04T10:00:60.000Z'], ['space-sep', '2026-11-04 10:00:00'], ['rfc2822', 'Wed, 04 Nov 2026 10:00:00 GMT'], ['epoch', '1970-01-01T00:00:00.000Z'], ['year-0', '0000-01-01T00:00:00.000Z'], ['year-9999', '9999-12-31T23:59:59.999Z'], ['max-time', '+275760-09-13T00:00:00.000Z'], ['over-max-time', '+275760-09-13T00:00:00.001Z']]) {
  add(`created-${n}`, ['CRP-ENV-005'], 'root', base({ createdAt: t }));
}

// ---- size bound: len(M)+95 <= 262144 (CRP-ENV-022)
{
  const probe = tsSign({ seed_hex: hex(KEYS.root.seed), draft: base({ payload: '' }) });
  const baseLen = Buffer.byteLength(probe.canonical, 'utf8');
  const fit = 262144 - baseLen;
  for (const d of [-1, 0, 1]) add(`size-payload-${fit + d}`, ['CRP-LIM-006', 'CRP-ENV-022'], 'root', base({ payload: 'a'.repeat(fit + d) }));
}

// ---- non-reproducible by design
add('seq-2pow53', ['CRP-ENV-006', 'CRP-ENV-020'], 'root', base({ seq: 2 ** 53 }), undefined, {
  rust: { verdict: { ok: false, error_code: NC }, divergence: ['KD-08'], basis: 'a u64 draft seq is bounded to 2^53-1 in both policies; TS accepts any integer-valued double' },
});

// ---- structured fuzz of drafts (deterministic)
const wordPool = ['', 'a', 'é', '😀', 'x'.repeat(40), 'k"q', 'a\\b', '\u0000', 'ǅ', '﻿'];
const numPool = [0, 1, -1, 0.5, 1e21, 1e-7, 2 ** 53 - 1, -0, 123.456, 1e300, 4.35, 0.000001];
function value(depth = 0) {
  const r = next();
  if (depth > 3 || r < 0.35) return pick([null, true, false, pick(numPool), pick(wordPool)]);
  if (r < 0.65) return Array.from({ length: int(4) }, () => value(depth + 1));
  const o = {};
  for (let i = 0, n = int(5); i < n; i++) o[pick(wordPool) + (next() < 0.5 ? String(int(5)) : '')] = value(depth + 1);
  return o;
}
for (let i = 0; i < 250; i++) {
  const who = pick(['root', 'device', 'relay']);
  const draft = base({ author: KEYS[who].did, payload: value(), seq: 1 + int(1000), prev: next() < 0.5 ? null : 'sha256-' + 'C'.repeat(43) });
  if (next() < 0.4) draft.ext = { ...(next() < 0.5 ? { stream: pick(wordPool) } : {}), ...(next() < 0.3 ? { n: pick(numPool) } : {}) };
  if (next() < 0.1) draft.createdAt = pick(['2026-11-04T10:00:00Z', '2026-11-04T10:00:00.123+05:30', '2026-11-04']);
  add(`fuzz-${String(i).padStart(3, '0')}`, ['CRP-SER-040'], who, draft, undefined);
}

// Keep the file small: a long run of one character becomes `payload_repeat`, and a long canonical envelope is
// recorded by length + SHA-256 (the Rust harness compares the same two values).
function compact(c) {
  const p = c.draft.payload;
  if (typeof p === 'string' && p.length > 2048 && new Set(p).size === 1) {
    c.draft = { ...c.draft };
    delete c.draft.payload;
    c.draft.payload_repeat = { text: p[0], times: p.length };
  }
  const e = c.expect;
  if (e.ok && e.canonical.length > 4096) {
    c.expect = { ok: true, canonical_len: Buffer.byteLength(e.canonical, 'utf8'), canonical_sha256: createHash('sha256').update(e.canonical).digest('hex'), cid: e.cid, sig: e.sig };
  }
}
cases.forEach(compact);
nonReproducible.forEach(compact);

const hist = {};
for (const c of cases) { const k = c.expect.ok ? 'OK' : c.expect.error_code; hist[k] = (hist[k] || 0) + 1; }
emit('envelope-sign-differential.json', {
  suite: 'envelope-sign-differential',
  version: 1,
  source: {
    generator: 'protocol/tools/vectorgen/federation/gen-envelope-sign-differential.mjs',
    oracle: 'packages/federation/src/protocol/signatures/envelope.ts signProtocolEnvelope; the signed envelope in RFC 8785 form (Ed25519 is deterministic) or the error code + ext field codes, recorded verbatim',
    oracle_sha256: oracleDigest(['packages/federation/src/protocol/signatures/envelope.ts', 'packages/security/src/cryptography/primitives.ts']),
    keys: 'repo golden seeds (protocol/test-vectors/federation/envelope-golden.json); all keys synthetic',
    clock: `none: signing reads no clock (draft createdAt is data); fixed ${new Date(NOW_MS).toISOString()} elsewhere`,
    portable_note: '`portable` is present only where the spec-strict policy differs from TS (KD-07 createdAt grammar, KD-10 signer is not the named key); computed by an independent predictor in the generator',
    verdict_histogram: hist,
  },
  non_reproducible: nonReproducible,
  cases,
});
