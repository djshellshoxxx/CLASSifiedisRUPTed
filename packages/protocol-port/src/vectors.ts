// Single source of test vectors for runConformance (asserts `expect`) and diffPorts (ignores `expect`, compares ports).
// Everything derives from the caller-supplied corpus + a few hard-coded edge cases. No fs, no port internals.
// Expected codes below are PINNED FROM LEGACY BEHAVIOUR and ratified as the port contract; change them only by an
// explicit contract decision (README "Contract pins"), never to make an adapter pass.
import { decodeBase64url, encodeBase64url } from '@classrup/security';
import { bytesToHex, hexToBytes, reverseKeys, utf8 } from './bytes.ts';
import type { ConformanceCorpus } from './corpus.ts';
import { malleableSig } from './oracles/ed25519.ts';
import type { EnvelopeDraft, PortVerifiedEnvelope, ProtocolPort, SignedEnvelope } from './port.ts';
import {
  asJson,
  draftOf,
  goldenEnvelope,
  goldenKey,
  goldenNames,
  goldenSeed,
  keyNameOf,
  secpDid,
  shortEdDid,
  signerKeyOf,
  type CanonVector,
  type CidVector,
  type DidDecodeVector,
  type DidEncodeVector,
  type Expect,
  type Json,
  type SignVector,
  type VerifyVector,
  withOwnProto,
} from './vectors-base.ts';

import { buildBoundaryDidDecodeVectors, buildBoundarySignVectors, buildBoundaryVerifyVectors } from './vectors-boundary.ts';
import { buildForgeryVerifyVectors } from './vectors-forgery.ts';

export { draftOf, goldenEnvelope, goldenKey, goldenNames, goldenSeed };
export type { CanonVector, CidVector, DidDecodeVector, DidEncodeVector, Expect, SignVector, VerifyVector };

export const SHA256_VECTORS = [
  { name: 'empty', bytes: new Uint8Array(0), expect: '47DEQpj8HBSa-_TImW-5JCeuQeRkm5NMpJWZG3hSuFU' },
  { name: 'abc', bytes: utf8('abc'), expect: 'ungWv48Bz-pBQUDeXa4iI7ADYaOWF3qctBD_YfIAFa0' },
] as const;

/* ---------------------------------------------------------------- canonicalize */

const deepArray = (n: number): unknown => {
  let v: unknown = 1;
  for (let i = 0; i < n; i++) v = [v];
  return v;
};
class NotPlain {
  readonly x = 1;
}

export function buildCanonVectors(corpus: ConformanceCorpus): CanonVector[] {
  const out: CanonVector[] = [];
  for (const v of corpus.rfc8785.vectors) {
    out.push({
      name: `jcs/rfc8785/${v.name}`,
      value: () => JSON.parse(v.inputJson) as unknown,
      expect: 'ok',
      expectBytes: utf8(v.expectedCanonical),
      ...(v.expectedHex === undefined ? {} : { expectHex: v.expectedHex }),
    });
  }
  for (const s of corpus.rfc8785.numberSamples) {
    out.push({
      name: `jcs/number/${s.ieee754Hex}`,
      value: () => new DataView(hexToBytes(s.ieee754Hex).buffer).getFloat64(0, false),
      expect: 'ok',
      expectBytes: utf8(s.expected),
    });
  }
  const accept: [string, () => unknown, string][] = [
    ['null', () => null, 'null'],
    ['empty-array', () => [], '[]'],
    ['empty-object', () => ({}), '{}'],
    ['depth-32', () => deepArray(32), `${'['.repeat(32)}1${']'.repeat(32)}`],
    // JCS keeps array order (only object members are sorted) and writes DEL and the line separators as literal characters
    ['array-order-preserved', () => ({ a: [3, 1, 2], b: ['b', 'a'] }), '{"a":[3,1,2],"b":["b","a"]}'],
    ['del-literal', () => ({ a: '\u007f' }), '{"a":"\u007f"}'],
    ['u2028-literal', () => ({ a: '\u2028\u2029' }), '{"a":"\u2028\u2029"}'],
  ];
  for (const [n, value, text] of accept) out.push({ name: `jcs/accept/${n}`, value, expect: 'ok', expectBytes: utf8(text) });
  const reject: [string, () => unknown][] = [
    ['undefined', () => undefined],
    ['nan', () => Number.NaN],
    ['infinity', () => Number.POSITIVE_INFINITY],
    ['function', () => () => 1],
    ['bigint', () => 1n],
    ['symbol', () => Symbol('x')],
    ['lone-surrogate-value', () => '\ud800'],
    ['lone-surrogate-key', () => ({ '\udc00': 1 })],
    ['cyclic', () => { const o: Json = {}; o['self'] = o; return o; }],
    ['date', () => new Date(0)],
    ['class-instance', () => new NotPlain()],
    ['sparse-array', () => [1, , 3]],
    ['undefined-member', () => ({ a: undefined })],
    ['depth-33', () => deepArray(33)],
  ];
  for (const [n, value] of reject) out.push({ name: `jcs/reject/${n}`, value, expect: n.startsWith('depth-') ? 'PORT_LIMIT_EXCEEDED' : 'PORT_CANONICALIZATION_FAILED' });
  return out;
}

/* ---------------------------------------------------------------- did:key */

export function buildDidEncodeVectors(corpus: ConformanceCorpus): DidEncodeVector[] {
  const out: DidEncodeVector[] = [];
  for (const n of goldenNames) {
    const k = goldenKey(corpus, n);
    out.push({ name: `did/encode/${keyNameOf[n]}`, bytes: () => decodeBase64url(k.publicKeyBase64url, 32), expect: 'ok', expectDid: k.did });
  }
  for (const v of corpus.rfc8032.vectors) out.push({ name: `did/encode/rfc8032/${v.name}`, bytes: () => hexToBytes(v.publicKey), expect: 'ok' });
  for (const [n, len] of [['key-31-bytes', 31], ['key-33-bytes', 33], ['key-empty', 0]] as const) {
    out.push({ name: `did/reject/encode-${n}`, bytes: () => new Uint8Array(len).fill(1), expect: 'PORT_DID_UNSUPPORTED' });
  }
  return out;
}

export function buildDidDecodeVectors(corpus: ConformanceCorpus): DidDecodeVector[] {
  const out: DidDecodeVector[] = [];
  for (const n of goldenNames) {
    const k = goldenKey(corpus, n);
    out.push({ name: `did/decode/${keyNameOf[n]}`, did: k.did, expect: 'ok', expectBytes: decodeBase64url(k.publicKeyBase64url, 32) });
  }
  const reject: [string, string][] = [
    ['secp256k1', secpDid()],
    ['ed25519-31-byte', shortEdDid()],
    ['not-a-did', 'abc'],
    ['did-web', 'did:web:example.com'],
    ['empty', ''],
    ['prefix-only', 'did:key:z'],
    ['bad-charset', 'did:key:z0OIl'],
  ];
  for (const [n, did] of reject) out.push({ name: `did/reject/decode-${n}`, did, expect: 'PORT_DID_UNSUPPORTED' });
  out.push(...buildBoundaryDidDecodeVectors(corpus));
  return out;
}

/* ---------------------------------------------------------------- cidOf */

export function buildCidVectors(corpus: ConformanceCorpus): CidVector[] {
  const out: CidVector[] = [];
  for (const n of goldenNames) {
    const g = goldenEnvelope(corpus, n);
    const bare = (): Json => { const { cid: _c, sig: _s, ...r } = asJson(g); return r; };
    const noSig = (): Json => { const { sig: _s, ...r } = asJson(g); return r; };
    out.push({ name: `golden/cid/${n}/full`, input: () => asJson(g), expect: 'ok', expectCid: g.cid });
    out.push({ name: `golden/cid/${n}/no-sig`, input: noSig, expect: 'ok', expectCid: g.cid });
    out.push({ name: `golden/cid/${n}/bare`, input: bare, expect: 'ok', expectCid: g.cid });
  }
  // A whole argument that is not a plain object is a caller bug (PORT_INVALID_INPUT, like didKeyDecode(5)); a value inside it
  // that JCS cannot write is PORT_CANONICALIZATION_FAILED; nesting beyond 32 is PORT_LIMIT_EXCEEDED.
  const reject: [string, () => unknown, Expect][] = [
    ['string', () => 'abc', 'PORT_INVALID_INPUT'],
    ['array', () => [], 'PORT_INVALID_INPUT'],
    ['null', () => null, 'PORT_INVALID_INPUT'],
    ['number', () => 1, 'PORT_INVALID_INPUT'],
    ['date', () => new Date(0), 'PORT_INVALID_INPUT'],
    ['non-json-member', () => ({ v: 1, payload: Number.NaN }), 'PORT_CANONICALIZATION_FAILED'],
    ['depth-33', () => ({ v: 1, payload: deepArray(32) }), 'PORT_LIMIT_EXCEEDED'],
    // an own `__proto__` member would be dropped from the hashed bytes by a plain JS copy: refused, never silently omitted
    ['proto-member', () => withOwnProto({ v: 1, payload: {} }), 'PORT_ENVELOPE_INVALID'],
  ];
  for (const [n, input, expect] of reject) out.push({ name: `cid/reject/${n}`, input, expect });
  // members named cid/sig INSIDE the payload are content (the runner compares this cid with the one without them)
  out.push({ name: 'cid/nested-cid-sig-keys-are-hashed/payload', input: () => ({ ...draftOf(goldenEnvelope(corpus, 'rootSigned')), payload: { cid: 'x', sig: 'y', inner: { cid: 1, sig: 2 } } }), expect: 'ok' });
  return out;
}

/* ---------------------------------------------------------------- signEnvelope */

export function buildSignVectors(corpus: ConformanceCorpus): SignVector[] {
  const out: SignVector[] = [];
  for (const n of goldenNames) {
    const g = goldenEnvelope(corpus, n);
    out.push({ name: `golden/resign/${n}`, draft: () => draftOf(g), secretKey: () => goldenSeed(corpus, n), expect: 'ok', expectEnvelope: g });
  }
  const root = goldenEnvelope(corpus, 'rootSigned');
  const key = () => goldenSeed(corpus, 'rootSigned');
  const base = (): Json => ({ ...draftOf(root) });
  const withDraft = (n: string, mod: (d: Json) => unknown, expect: Expect, k: () => Uint8Array = key): void => {
    out.push({ name: `sign/reject/${n}`, draft: () => mod(base()) as EnvelopeDraft, secretKey: k, expect });
  };
  withDraft('version-2', (d) => ({ ...d, v: 2 }), 'PORT_UNSUPPORTED_VERSION');
  withDraft('seq-zero', (d) => ({ ...d, seq: 0 }), 'PORT_ENVELOPE_INVALID');
  withDraft('seq-fraction', (d) => ({ ...d, seq: 1.5 }), 'PORT_ENVELOPE_INVALID');
  withDraft('type-empty', (d) => ({ ...d, type: '' }), 'PORT_ENVELOPE_INVALID');
  withDraft('createdAt-garbage', (d) => ({ ...d, createdAt: 'not-a-timestamp' }), 'PORT_ENVELOPE_INVALID');
  withDraft('prev-number', (d) => ({ ...d, prev: 123 }), 'PORT_ENVELOPE_INVALID');
  withDraft('payload-missing', (d) => ({ ...d, payload: undefined }), 'PORT_ENVELOPE_INVALID');
  withDraft('payload-nan', (d) => ({ ...d, payload: { n: Number.NaN } }), 'PORT_CANONICALIZATION_FAILED');
  withDraft('draft-array', () => [], 'PORT_INVALID_INPUT');
  withDraft('oversize', (d) => ({ ...d, payload: { pad: 'a'.repeat(262144) } }), 'PORT_LIMIT_EXCEEDED');
  withDraft('author-not-did', (d) => ({ ...d, author: 'did:key:bad' }), 'PORT_DID_UNSUPPORTED');
  withDraft('author-secp256k1', (d) => ({ ...d, author: secpDid() }), 'PORT_DID_UNSUPPORTED');
  withDraft('signerKey-not-did', (d) => ({ ...d, ext: { stream: 'pub', signerKey: 'did:key:bad' } }), 'PORT_DID_UNSUPPORTED');
  withDraft('signerKey-non-string', (d) => ({ ...d, ext: { stream: 'pub', signerKey: 123 } }), 'PORT_DID_UNSUPPORTED');
  withDraft('ext-not-object', (d) => ({ ...d, ext: 'x' }), 'PORT_INVALID_INPUT');
  withDraft('secret-31-bytes', (d) => d, 'PORT_INVALID_INPUT', () => new Uint8Array(31));
  withDraft('secret-33-bytes', (d) => d, 'PORT_INVALID_INPUT', () => new Uint8Array(33));
  withDraft('secret-not-bytes', (d) => d, 'PORT_INVALID_INPUT', () => 'k' as unknown as Uint8Array);
  withDraft('secret-64-bytes', (d) => d, 'PORT_INVALID_INPUT', () => new Uint8Array([...key(), ...key()])); // seed||seed: a "libsodium style" secret is NOT accepted
  // every member is REQUIRED on a draft: nothing is defaulted
  for (const m of ['v', 'type', 'author', 'createdAt', 'seq', 'prev', 'payload'] as const) {
    withDraft(`missing-${m}`, (d) => { const c = { ...d }; delete c[m]; return c; }, 'PORT_ENVELOPE_INVALID');
  }
  withDraft('author-not-string', (d) => ({ ...d, author: 123 }), 'PORT_ENVELOPE_INVALID');
  withDraft('proto-member', (d) => withOwnProto(d), 'PORT_ENVELOPE_INVALID');
  out.push(...buildBoundarySignVectors(corpus));
  return out;
}

/** RFC 8032 section 7.1 keys driven through the port: author = did(pk), sign with sk, must verify under did(pk). */
export async function buildRfc8032SignVectors(corpus: ConformanceCorpus, port: ProtocolPort): Promise<SignVector[]> {
  const root = goldenEnvelope(corpus, 'rootSigned');
  const out: SignVector[] = [];
  for (const v of corpus.rfc8032.vectors) {
    const enc = await port.didKeyEncode(hexToBytes(v.publicKey));
    if (!enc.ok) throw new Error(`did encode failed for ${v.name}: ${enc.error.code}`);
    const author = enc.value;
    out.push({
      name: `rfc8032/${v.name}`,
      draft: () => ({ ...draftOf(root), author, payload: { msgHex: v.messageHex, vector: v.name }, ext: { stream: 'pub' } }),
      secretKey: () => hexToBytes(v.secretKey),
      expect: 'ok',
    });
  }
  return out;
}

/* ---------------------------------------------------------------- verifyEnvelope */

function flipFirstPayloadString(env: SignedEnvelope): string {
  const c = asJson(env);
  const payload = c['payload'] as Json;
  const field = Object.keys(payload).find((k) => typeof payload[k] === 'string' && (payload[k] as string).length > 0);
  if (field === undefined) throw new Error('golden payload has no string field to flip');
  const s = payload[field] as string;
  payload[field] = String.fromCharCode(s.charCodeAt(0) ^ 1) + s.slice(1);
  return JSON.stringify(c);
}

/** `helper` derives inputs that need cid/sign (resigned envelopes); it never decides pass/fail. */
export function buildVerifyVectors(corpus: ConformanceCorpus, helper: ProtocolPort): VerifyVector[] {
  const out: VerifyVector[] = [];
  const R = goldenEnvelope(corpus, 'rootSigned');
  const D = goldenEnvelope(corpus, 'deviceSigned');
  const text = (s: string) => async (): Promise<string> => s;
  const edit = (e: SignedEnvelope, fn: (c: Json) => void): (() => Promise<string>) => text(JSON.stringify((() => { const c = asJson(e); fn(c); return c; })()));
  const add = (name: string, wire: () => Promise<string | Uint8Array>, expect: Expect, extra: Partial<VerifyVector> = {}): void => {
    out.push({ name, wire, expect, ...extra });
  };
  const value = (e: SignedEnvelope): Omit<PortVerifiedEnvelope, 'envelope'> => ({ cid: e.cid, author: e.author, signerKey: signerKeyOf(e), signerIsAuthor: signerKeyOf(e) === e.author });

  for (const n of goldenNames) {
    const g = goldenEnvelope(corpus, n);
    add(`golden/verify/${n}`, text(JSON.stringify(g)), 'ok', { expectValue: value(g) });
    add(`golden/verify-bytes/${n}`, async () => utf8(JSON.stringify(g)), 'ok', { expectValue: value(g) });
    add(`verify/key-order-reversed/${n}`, text(JSON.stringify(reverseKeys(g))), 'ok', { expectValue: value(g) });
    add(`verify/whitespace-pretty/${n}`, text(JSON.stringify(g, null, 2)), 'ok', { expectValue: value(g) });
    add(`tamper/payload-bitflip/${n}`, text(flipFirstPayloadString(g)), 'PORT_CID_MISMATCH');
  }

  add('tamper/payload-field-added', edit(R, (c) => { (c['payload'] as Json)['extra'] = 1; }), 'PORT_CID_MISMATCH');
  add('tamper/unknown-top-level-field', edit(R, (c) => { c['extra'] = 1; }), 'PORT_CID_MISMATCH');
  add('tamper/cid-bitflip', edit(R, (c) => { const s = R.cid; c['cid'] = `${s.slice(0, 10)}${s[10] === 'A' ? 'B' : 'A'}${s.slice(11)}`; }), 'PORT_CID_MISMATCH');
  add('tamper/cid-malformed', edit(R, (c) => { c['cid'] = 'sha256-short'; }), 'PORT_CID_MISMATCH');
  add('tamper/cid-hex-format', edit(R, (c) => { c['cid'] = `sha256-${bytesToHex(decodeBase64url(R.cid.slice('sha256-'.length), 32))}`; }), 'PORT_CID_MISMATCH');
  add('tamper/cid-missing', edit(R, (c) => { delete c['cid']; }), 'PORT_CID_MISMATCH');

  add('tamper/sig-swapped-from-other-envelope', edit(R, (c) => { c['sig'] = D.sig; }), 'PORT_SIGNATURE_INVALID');
  add('tamper/sig-bitflip', edit(R, (c) => { const b = decodeBase64url(R.sig, 64).slice(); b[10] = (b[10] ?? 0) ^ 8; c['sig'] = encodeBase64url(b); }), 'PORT_SIGNATURE_INVALID');
  add('tamper/sig-63-bytes', edit(R, (c) => { c['sig'] = encodeBase64url(new Uint8Array(63)); }), 'PORT_SIGNATURE_INVALID');
  add('tamper/sig-65-bytes', edit(R, (c) => { c['sig'] = encodeBase64url(new Uint8Array(65)); }), 'PORT_SIGNATURE_INVALID');
  add('tamper/sig-padded-base64', edit(R, (c) => { c['sig'] = `${R.sig}==`; }), 'PORT_SIGNATURE_INVALID');
  add('tamper/sig-missing', edit(R, (c) => { delete c['sig']; }), 'PORT_SIGNATURE_INVALID');
  add('tamper/sig-malleable-S-plus-L', edit(R, (c) => { c['sig'] = malleableSig(R.sig); }), 'PORT_SIGNATURE_INVALID');

  const rootDid = goldenKey(corpus, 'rootSigned').did;
  add('tamper/signerKey-swapped-cid-stale', edit(D, (c) => { (c['ext'] as Json)['signerKey'] = rootDid; }), 'PORT_CID_MISMATCH');
  add(
    'tamper/signerKey-swapped-cid-fixed',
    async () => {
      const c = asJson(D);
      (c['ext'] as Json)['signerKey'] = rootDid;
      const cid = await helper.cidOf(c);
      if (!cid.ok) throw new Error(`helper cidOf failed: ${cid.error.code}`);
      c['cid'] = cid.value;
      return JSON.stringify(c);
    },
    'PORT_SIGNATURE_INVALID',
  );
  add(
    'tamper/signerKey-wrong-key-signed',
    async () => {
      const s = await helper.signEnvelope(draftOf(D), goldenSeed(corpus, 'rootSigned'));
      if (!s.ok) throw new Error(`helper signEnvelope failed: ${s.error.code}`);
      return JSON.stringify(s.value);
    },
    'PORT_SIGNATURE_INVALID',
  );
  add('tamper/signerKey-secp256k1-did', edit(D, (c) => { (c['ext'] as Json)['signerKey'] = secpDid(); }), 'PORT_DID_UNSUPPORTED');
  add('tamper/author-secp256k1-did', edit(R, (c) => { c['author'] = secpDid(); }), 'PORT_DID_UNSUPPORTED');
  add('tamper/author-not-string', edit(R, (c) => { c['author'] = 123; }), 'PORT_ENVELOPE_INVALID');

  add('tamper/version-2', edit(R, (c) => { c['v'] = 2; }), 'PORT_UNSUPPORTED_VERSION');
  add('tamper/version-string-1', edit(R, (c) => { c['v'] = '1'; }), 'PORT_UNSUPPORTED_VERSION');
  add('tamper/version-missing', edit(R, (c) => { delete c['v']; }), 'PORT_ENVELOPE_INVALID');
  add('tamper/seq-zero', edit(R, (c) => { c['seq'] = 0; }), 'PORT_ENVELOPE_INVALID');
  add('tamper/createdAt-garbage', edit(R, (c) => { c['createdAt'] = 'yesterday-ish'; }), 'PORT_ENVELOPE_INVALID');
  add('tamper/type-empty', edit(R, (c) => { c['type'] = ''; }), 'PORT_ENVELOPE_INVALID');
  add('tamper/prev-number', edit(R, (c) => { c['prev'] = 7; }), 'PORT_ENVELOPE_INVALID');
  add('tamper/trailing-garbage', text(`${JSON.stringify(R)}x`), 'PORT_NOT_CANONICAL');

  // Strict wire parsing: rejected before any hash/signature work.
  const head = `{"v":1,"type":"t","author":"${R.author}","createdAt":"${R.createdAt}","seq":1,"prev":null`;
  const tail = `,"ext":{},"cid":"sha256-${'A'.repeat(43)}","sig":"${'A'.repeat(86)}"}`;
  let nested = '1';
  for (let i = 0; i < 32; i++) nested = `{"k":${nested}}`;
  // Wire verdicts: unparseable text/bytes NOT_CANONICAL; strict JSON that is no envelope object ENVELOPE_INVALID; size/depth LIMIT_EXCEEDED.
  const strict: [string, () => Promise<string | Uint8Array>, Expect][] = [
    ['empty', text(''), 'PORT_NOT_CANONICAL'],
    ['truncated', text('{'), 'PORT_NOT_CANONICAL'],
    ['array', text('[]'), 'PORT_ENVELOPE_INVALID'],
    ['null', text('null'), 'PORT_ENVELOPE_INVALID'],
    ['number', text('1'), 'PORT_ENVELOPE_INVALID'],
    ['duplicate-keys', text('{"a":1,"a":2}'), 'PORT_NOT_CANONICAL'],
    ['duplicate-keys-nested', text(`${head},"payload":{"k":1,"k":2}${tail}`), 'PORT_NOT_CANONICAL'],
    ['lone-surrogate', text(`${head},"payload":{"s":"\\ud800"}${tail}`), 'PORT_NOT_CANONICAL'],
    ['nonfinite-number', text(`${head},"payload":{"n":1e400}${tail}`), 'PORT_NOT_CANONICAL'],
    ['depth-33', text(`${head},"payload":${nested}${tail}`), 'PORT_LIMIT_EXCEEDED'],
    ['oversize', edit(R, (c) => { (c['payload'] as Json)['pad'] = 'a'.repeat(262144); }), 'PORT_LIMIT_EXCEEDED'],
    ['invalid-utf8-bytes', async () => Uint8Array.from([0x7b, 0xff, 0xfe, 0x7d]), 'PORT_NOT_CANONICAL'],
    // JSON whitespace is exactly SP, HT, LF, CR: NBSP, VT, FF and a BOM char are not, so a trim() in front of the parser is a defect
    ['whitespace-nbsp', text(`\u00a0${JSON.stringify(R)}`), 'PORT_NOT_CANONICAL'],
    ['whitespace-vt', text(`\u000b${JSON.stringify(R)}`), 'PORT_NOT_CANONICAL'],
    ['whitespace-ff', text(`\u000c${JSON.stringify(R)}`), 'PORT_NOT_CANONICAL'],
    ['bom-string', text(`\ufeff${JSON.stringify(R)}`), 'PORT_NOT_CANONICAL'],
  ];
  for (const [n, wire, expect] of strict) add(`verify/strict/${n}`, wire, expect);
  add('verify/whitespace-ascii-padded', text(` \t\r\n${JSON.stringify(R)} \t\r\n`), 'ok', { expectValue: value(R) });

  // An own `__proto__` member is refused: a plain JS copy drops it from the hashed bytes, so cid and signature would be
  // checked over a different envelope than the one the app would see (checked before version/structure, cid is stale on purpose).
  for (const [n, literal] of [['null', 'null'], ['string', '"x"'], ['number', '1'], ['object', '{"a":1}']] as const) {
    add(`tamper/proto-member-unsigned/${n}`, text(`{"__proto__":${literal},${JSON.stringify(R).slice(1)}`), 'PORT_ENVELOPE_INVALID');
  }

  // ext.crit: signer lists a critical extension; verifier must understand it.
  const critWireOf = (names: string[]): (() => Promise<string>) => async (): Promise<string> => {
    const ext = { stream: 'pub', crit: names, ...Object.fromEntries(names.map((n) => [n, 1])) };
    const s = await helper.signEnvelope({ ...draftOf(R), ext }, goldenSeed(corpus, 'rootSigned'));
    if (!s.ok) throw new Error(`helper signEnvelope failed: ${s.error.code}`);
    return JSON.stringify(s.value);
  };
  const critWire = critWireOf(['x-feature']);
  const critTwo = critWireOf(['x-feat-a', 'x-feat-b']);
  add('verify/ext-crit-unknown', critWire, 'PORT_EXT_REJECTED');
  add('verify/ext-crit-understood', critWire, 'ok', { opts: { understoodExt: ['x-feature'] } });
  // EVERY critical member must be understood, by exact (case-sensitive, whole-string) match; the list's order and extras do not matter
  add('verify/ext-crit-partially-understood', critTwo, 'PORT_EXT_REJECTED', { opts: { understoodExt: ['x-feat-a'] } });
  add('verify/ext-crit-partially-understood-reversed', critTwo, 'PORT_EXT_REJECTED', { opts: { understoodExt: ['x-feat-b'] } });
  add('verify/ext-crit-all-understood', critTwo, 'ok', { opts: { understoodExt: ['x-other', 'x-feat-b', 'x-feat-a'] } });
  add('verify/ext-crit-understood-case-differs', critWire, 'PORT_EXT_REJECTED', { opts: { understoodExt: ['X-FEATURE'] } });
  add('verify/ext-crit-understood-prefix', critWire, 'PORT_EXT_REJECTED', { opts: { understoodExt: ['x-feat'] } });
  add('verify/ext-crit-understood-superstring', critWire, 'PORT_EXT_REJECTED', { opts: { understoodExt: ['x-feature-2'] } });
  add('verify/ext-crit-understood-padded', critWire, 'PORT_EXT_REJECTED', { opts: { understoodExt: [' x-feature '] } });
  add('verify/ext-crit-empty-understood-list', critWire, 'PORT_EXT_REJECTED', { opts: { understoodExt: [] } });

  out.push(...buildBoundaryVerifyVectors(corpus, helper));
  out.push(...buildForgeryVerifyVectors(corpus, helper));
  return out;
}

/** Case name shared by runConformance and diffPorts for a mistyped-argument case: `<area>/invalid-input/<name>`. */
export const invalidArgCaseName = (c: { readonly op: string; readonly name: string }): string =>
  `${c.op === 'verifyEnvelope' ? 'verify' : c.op === 'sha256Base64url' ? 'sha256' : 'did'}/invalid-input/${c.name}`;

/** Mistyped arguments: PORT_INVALID_INPUT, never a throw. */
export const INVALID_ARG_CASES: readonly { readonly name: string; readonly op: 'verifyEnvelope' | 'sha256Base64url' | 'didKeyEncode' | 'didKeyDecode'; readonly arg: unknown }[] = [
  { name: 'verify-undefined', op: 'verifyEnvelope', arg: undefined },
  { name: 'verify-number', op: 'verifyEnvelope', arg: 123 },
  { name: 'verify-object', op: 'verifyEnvelope', arg: {} },
  { name: 'verify-null', op: 'verifyEnvelope', arg: null },
  { name: 'sha256-string', op: 'sha256Base64url', arg: 'abc' },
  { name: 'sha256-undefined', op: 'sha256Base64url', arg: undefined },
  { name: 'didKeyEncode-string', op: 'didKeyEncode', arg: 'abc' },
  { name: 'didKeyDecode-number', op: 'didKeyDecode', arg: 5 },
  { name: 'didKeyDecode-bytes', op: 'didKeyDecode', arg: new Uint8Array(3) },
  // a plain number[] is not a Uint8Array, however byte-like it looks
  { name: 'sha256-number-array', op: 'sha256Base64url', arg: [97, 98, 99] },
  { name: 'didKeyEncode-number-array', op: 'didKeyEncode', arg: Array.from({ length: 32 }, () => 1) },
];
