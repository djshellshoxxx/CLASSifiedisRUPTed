// Single source of test vectors for runConformance (asserts `expect`) and diffPorts (ignores `expect`, compares ports).
// Everything derives from the caller-supplied corpus + a few hard-coded edge cases. No fs, no port internals.
// Expected codes below are PINNED FROM LEGACY BEHAVIOUR and ratified as the port contract; change them only by an
// explicit contract decision (README "Contract pins"), never to make an adapter pass.
import {
  b64urlDecode,
  b64urlEncode,
  bytesToHex,
  cloneJson,
  didKeyFromMulticodec,
  hexToBytes,
  reverseKeys,
  utf8,
} from './bytes.ts';
import type { ConformanceCorpus } from './corpus.ts';
import type { PortErrorCode } from './errors.ts';
import type { EnvelopeDraft, ProtocolPort, SignedEnvelope, VerifiedEnvelope, VerifyOptions } from './port.ts';

export type Expect = 'ok' | PortErrorCode;
type Json = Record<string, unknown>;

export const SHA256_VECTORS = [
  { name: 'empty', bytes: new Uint8Array(0), expect: '47DEQpj8HBSa-_TImW-5JCeuQeRkm5NMpJWZG3hSuFU' },
  { name: 'abc', bytes: utf8('abc'), expect: 'ungWv48Bz-pBQUDeXa4iI7ADYaOWF3qctBD_YfIAFa0' },
] as const;

const GOLDEN_NAMES = ['rootSigned', 'deviceSigned', 'relaySigned'] as const;
const KEY_OF = { rootSigned: 'root', deviceSigned: 'device', relaySigned: 'relay' } as const;
type GoldenName = (typeof GOLDEN_NAMES)[number];

export const goldenNames = GOLDEN_NAMES;
export const goldenEnvelope = (c: ConformanceCorpus, n: GoldenName): SignedEnvelope => c.envelopeGolden.federationEnvelopes[n];
export const goldenSeed = (c: ConformanceCorpus, n: GoldenName): Uint8Array => hexToBytes(c.envelopeGolden.keys[KEY_OF[n]].seedHex);
export const goldenKey = (c: ConformanceCorpus, n: GoldenName) => c.envelopeGolden.keys[KEY_OF[n]];

export function draftOf(env: SignedEnvelope): EnvelopeDraft {
  const { cid: _cid, sig: _sig, ...rest } = cloneJson(env) as SignedEnvelope;
  return rest;
}

const asJson = (e: SignedEnvelope): Json => cloneJson(e) as unknown as Json;

const secpDid = (): string => didKeyFromMulticodec(new Uint8Array([0xe7, 0x01, ...new Uint8Array(33).fill(2)]));
const shortEdDid = (): string => didKeyFromMulticodec(new Uint8Array([0xed, 0x01, ...new Uint8Array(31).fill(3)]));
const signerKeyOf = (e: SignedEnvelope): string => (typeof e.ext?.['signerKey'] === 'string' ? e.ext['signerKey'] : e.author);

/* ---------------------------------------------------------------- canonicalize */
export interface CanonVector {
  readonly name: string;
  readonly value: () => unknown;
  readonly expect: Expect;
  readonly expectBytes?: Uint8Array;
  readonly expectHex?: string;
}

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
  for (const [n, value] of reject) out.push({ name: `jcs/reject/${n}`, value, expect: 'PORT_NOT_CANONICAL' });
  return out;
}

/* ---------------------------------------------------------------- did:key */
export interface DidEncodeVector { readonly name: string; readonly bytes: () => Uint8Array; readonly expect: Expect; readonly expectDid?: string }
export interface DidDecodeVector { readonly name: string; readonly did: string; readonly expect: Expect; readonly expectBytes?: Uint8Array }

export function buildDidEncodeVectors(corpus: ConformanceCorpus): DidEncodeVector[] {
  const out: DidEncodeVector[] = [];
  for (const n of GOLDEN_NAMES) {
    const k = goldenKey(corpus, n);
    out.push({ name: `did/encode/${KEY_OF[n]}`, bytes: () => b64urlDecode(k.publicKeyBase64url), expect: 'ok', expectDid: k.did });
  }
  for (const v of corpus.rfc8032.vectors) out.push({ name: `did/encode/rfc8032/${v.name}`, bytes: () => hexToBytes(v.publicKey), expect: 'ok' });
  for (const [n, len] of [['key-31-bytes', 31], ['key-33-bytes', 33], ['key-empty', 0]] as const) {
    out.push({ name: `did/reject/encode-${n}`, bytes: () => new Uint8Array(len).fill(1), expect: 'PORT_DID_UNSUPPORTED' });
  }
  return out;
}

export function buildDidDecodeVectors(corpus: ConformanceCorpus): DidDecodeVector[] {
  const out: DidDecodeVector[] = [];
  for (const n of GOLDEN_NAMES) {
    const k = goldenKey(corpus, n);
    out.push({ name: `did/decode/${KEY_OF[n]}`, did: k.did, expect: 'ok', expectBytes: b64urlDecode(k.publicKeyBase64url) });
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
  return out;
}

/* ---------------------------------------------------------------- cidOf */
export interface CidVector { readonly name: string; readonly input: () => unknown; readonly expect: Expect; readonly expectCid?: string }

export function buildCidVectors(corpus: ConformanceCorpus): CidVector[] {
  const out: CidVector[] = [];
  for (const n of GOLDEN_NAMES) {
    const g = goldenEnvelope(corpus, n);
    const bare = (): Json => { const { cid: _c, sig: _s, ...r } = asJson(g); return r; };
    const noSig = (): Json => { const { sig: _s, ...r } = asJson(g); return r; };
    out.push({ name: `golden/cid/${n}/full`, input: () => asJson(g), expect: 'ok', expectCid: g.cid });
    out.push({ name: `golden/cid/${n}/no-sig`, input: noSig, expect: 'ok', expectCid: g.cid });
    out.push({ name: `golden/cid/${n}/bare`, input: bare, expect: 'ok', expectCid: g.cid });
  }
  const reject: [string, () => unknown][] = [
    ['string', () => 'abc'],
    ['array', () => []],
    ['null', () => null],
    ['number', () => 1],
    ['non-json-member', () => ({ v: 1, payload: Number.NaN })],
  ];
  for (const [n, input] of reject) out.push({ name: `cid/reject/${n}`, input, expect: 'PORT_NOT_CANONICAL' });
  return out;
}

/* ---------------------------------------------------------------- signEnvelope */
export interface SignVector {
  readonly name: string;
  readonly draft: () => EnvelopeDraft;
  readonly secretKey: () => Uint8Array;
  readonly expect: Expect;
  readonly expectEnvelope?: SignedEnvelope;
}

export function buildSignVectors(corpus: ConformanceCorpus): SignVector[] {
  const out: SignVector[] = [];
  for (const n of GOLDEN_NAMES) {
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
  withDraft('seq-zero', (d) => ({ ...d, seq: 0 }), 'PORT_NOT_CANONICAL');
  withDraft('seq-fraction', (d) => ({ ...d, seq: 1.5 }), 'PORT_NOT_CANONICAL');
  withDraft('type-empty', (d) => ({ ...d, type: '' }), 'PORT_NOT_CANONICAL');
  withDraft('createdAt-garbage', (d) => ({ ...d, createdAt: 'not-a-timestamp' }), 'PORT_NOT_CANONICAL');
  withDraft('prev-number', (d) => ({ ...d, prev: 123 }), 'PORT_NOT_CANONICAL');
  withDraft('payload-missing', (d) => ({ ...d, payload: undefined }), 'PORT_NOT_CANONICAL');
  withDraft('payload-nan', (d) => ({ ...d, payload: { n: Number.NaN } }), 'PORT_NOT_CANONICAL');
  withDraft('draft-array', () => [], 'PORT_NOT_CANONICAL');
  withDraft('oversize', (d) => ({ ...d, payload: { pad: 'a'.repeat(262144) } }), 'PORT_NOT_CANONICAL');
  withDraft('author-not-did', (d) => ({ ...d, author: 'did:key:bad' }), 'PORT_DID_UNSUPPORTED');
  withDraft('author-secp256k1', (d) => ({ ...d, author: secpDid() }), 'PORT_DID_UNSUPPORTED');
  withDraft('signerKey-not-did', (d) => ({ ...d, ext: { stream: 'pub', signerKey: 'did:key:bad' } }), 'PORT_DID_UNSUPPORTED');
  withDraft('signerKey-non-string', (d) => ({ ...d, ext: { stream: 'pub', signerKey: 123 } }), 'PORT_DID_UNSUPPORTED');
  withDraft('ext-not-object', (d) => ({ ...d, ext: 'x' }), 'PORT_INVALID_INPUT');
  withDraft('secret-31-bytes', (d) => d, 'PORT_INVALID_INPUT', () => new Uint8Array(31));
  withDraft('secret-33-bytes', (d) => d, 'PORT_INVALID_INPUT', () => new Uint8Array(33));
  withDraft('secret-not-bytes', (d) => d, 'PORT_INVALID_INPUT', () => 'k' as unknown as Uint8Array);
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
export interface VerifyVector {
  readonly name: string;
  readonly wire: () => Promise<string | Uint8Array>;
  readonly opts?: VerifyOptions;
  readonly expect: Expect;
  readonly expectValue?: VerifiedEnvelope;
}

function flipFirstPayloadString(env: SignedEnvelope): string {
  const c = asJson(env);
  const payload = c['payload'] as Json;
  const field = Object.keys(payload).find((k) => typeof payload[k] === 'string' && (payload[k] as string).length > 0);
  if (field === undefined) throw new Error('golden payload has no string field to flip');
  const s = payload[field] as string;
  payload[field] = String.fromCharCode(s.charCodeAt(0) ^ 1) + s.slice(1);
  return JSON.stringify(c);
}

const L = 2n ** 252n + 27742317777372353535851937790883648493n;

function malleableSig(sig: string): string {
  const bytes = b64urlDecode(sig).slice();
  let s = 0n;
  for (let i = 31; i >= 0; i--) s = (s << 8n) | BigInt(bytes[32 + i] ?? 0);
  let t = s + L < 1n << 256n ? s + L : L;
  for (let i = 0; i < 32; i++) {
    bytes[32 + i] = Number(t & 0xffn);
    t >>= 8n;
  }
  return b64urlEncode(bytes);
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
  const value = (e: SignedEnvelope): VerifiedEnvelope => ({ cid: e.cid, author: e.author, signerKey: signerKeyOf(e) });

  for (const n of GOLDEN_NAMES) {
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
  add('tamper/cid-hex-format', edit(R, (c) => { c['cid'] = `sha256-${bytesToHex(b64urlDecode(R.cid.slice('sha256-'.length)))}`; }), 'PORT_CID_MISMATCH');
  add('tamper/cid-missing', edit(R, (c) => { delete c['cid']; }), 'PORT_CID_MISMATCH');

  add('tamper/sig-swapped-from-other-envelope', edit(R, (c) => { c['sig'] = D.sig; }), 'PORT_SIGNATURE_INVALID');
  add('tamper/sig-bitflip', edit(R, (c) => { const b = b64urlDecode(R.sig).slice(); b[10] = (b[10] ?? 0) ^ 8; c['sig'] = b64urlEncode(b); }), 'PORT_SIGNATURE_INVALID');
  add('tamper/sig-63-bytes', edit(R, (c) => { c['sig'] = b64urlEncode(new Uint8Array(63)); }), 'PORT_SIGNATURE_INVALID');
  add('tamper/sig-65-bytes', edit(R, (c) => { c['sig'] = b64urlEncode(new Uint8Array(65)); }), 'PORT_SIGNATURE_INVALID');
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
  add('tamper/author-not-string', edit(R, (c) => { c['author'] = 123; }), 'PORT_NOT_CANONICAL');

  add('tamper/version-2', edit(R, (c) => { c['v'] = 2; }), 'PORT_UNSUPPORTED_VERSION');
  add('tamper/version-string-1', edit(R, (c) => { c['v'] = '1'; }), 'PORT_UNSUPPORTED_VERSION');
  add('tamper/version-missing', edit(R, (c) => { delete c['v']; }), 'PORT_NOT_CANONICAL');
  add('tamper/seq-zero', edit(R, (c) => { c['seq'] = 0; }), 'PORT_NOT_CANONICAL');
  add('tamper/createdAt-garbage', edit(R, (c) => { c['createdAt'] = 'yesterday-ish'; }), 'PORT_NOT_CANONICAL');
  add('tamper/type-empty', edit(R, (c) => { c['type'] = ''; }), 'PORT_NOT_CANONICAL');
  add('tamper/prev-number', edit(R, (c) => { c['prev'] = 7; }), 'PORT_NOT_CANONICAL');
  add('tamper/trailing-garbage', text(`${JSON.stringify(R)}x`), 'PORT_NOT_CANONICAL');

  // Strict wire parsing: rejected before any hash/signature work.
  const head = `{"v":1,"type":"t","author":"${R.author}","createdAt":"${R.createdAt}","seq":1,"prev":null`;
  const tail = `,"ext":{},"cid":"sha256-${'A'.repeat(43)}","sig":"${'A'.repeat(86)}"}`;
  let nested = '1';
  for (let i = 0; i < 32; i++) nested = `{"k":${nested}}`;
  const strict: [string, () => Promise<string | Uint8Array>][] = [
    ['empty', text('')],
    ['truncated', text('{')],
    ['array', text('[]')],
    ['null', text('null')],
    ['number', text('1')],
    ['duplicate-keys', text('{"a":1,"a":2}')],
    ['duplicate-keys-nested', text(`${head},"payload":{"k":1,"k":2}${tail}`)],
    ['lone-surrogate', text(`${head},"payload":{"s":"\\ud800"}${tail}`)],
    ['nonfinite-number', text(`${head},"payload":{"n":1e400}${tail}`)],
    ['depth-33', text(`${head},"payload":${nested}${tail}`)],
    ['oversize', edit(R, (c) => { (c['payload'] as Json)['pad'] = 'a'.repeat(262144); })],
    ['invalid-utf8-bytes', async () => Uint8Array.from([0x7b, 0xff, 0xfe, 0x7d])],
  ];
  for (const [n, wire] of strict) add(`verify/strict/${n}`, wire, 'PORT_NOT_CANONICAL');

  // ext.crit: signer lists a critical extension; verifier must understand it.
  const critDraft = (): EnvelopeDraft => ({ ...draftOf(R), ext: { stream: 'pub', crit: ['x-feature'], 'x-feature': 1 } });
  const critWire = async (): Promise<string> => {
    const s = await helper.signEnvelope(critDraft(), goldenSeed(corpus, 'rootSigned'));
    if (!s.ok) throw new Error(`helper signEnvelope failed: ${s.error.code}`);
    return JSON.stringify(s.value);
  };
  add('verify/ext-crit-unknown', critWire, 'PORT_INVALID_INPUT');
  add('verify/ext-crit-understood', critWire, 'ok', { opts: { understoodExt: ['x-feature'] } });
  return out;
}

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
];
