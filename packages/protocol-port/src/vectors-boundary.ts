// Boundary and contract-pin vectors for the parts of CTR-FED-001 a Rust SDK could plausibly implement differently:
// ext rules (type, 4096 B cap, ext.crit shapes), the 262144 B envelope cap and the +95 B signature overhead, did:key
// SYNTAX (fragment, whitespace, case), unknown top-level members, and "author is a claim" (signerIsAuthor).
//
// Strictness decisions (README "Contract pins"):
//  - createdAt: RFC 3339 forms with `Z`, `+hh:mm`, with or without fractional seconds are pinned ACCEPTED; empty and
//    non-string are pinned REJECTED. Legacy ALSO accepts anything Date.parse accepts ('1', '2026', '2026-11-04', RFC 2822...):
//    that laxness is engine-dependent and deliberately NOT pinned (no vector, SDK may reject it).
//  - prev: null or a string. Format ("sha256-<43>") is chain validation (CTR-FED-001 FED-8), outside the port: legacy
//    accepts any string, so `prev:'garbage'` is NOT pinned either way. Non-string, non-null is pinned REJECTED.
//  - seq: JSON integer >= 1; 2^53-1 pinned ACCEPTED, 0/negative/fraction/string pinned REJECTED. Unsafe integers (> 2^53-1)
//    are not exactly representable in JS numbers and are NOT pinned.
import { ed25519Sign, encodeBase64url } from '@classrup/security';
import { utf8 } from './bytes.ts';
import type { ConformanceCorpus } from './corpus.ts';
import { stableStringify } from './oracles/stable-stringify.ts';
import type { EnvelopeDraft, ProtocolPort } from './port.ts';
import {
  asJson,
  draftOf,
  goldenEnvelope,
  goldenKey,
  goldenSeed,
  type DidDecodeVector,
  type Expect,
  type Json,
  type SignVector,
  type VerifyVector,
} from './vectors-base.ts';

export const MAX_ENVELOPE_WIRE_BYTES = 262144;
export const MAX_EXT_CANONICAL_BYTES = 4096;
const SIG_AND_CID_PLACEHOLDER = { cid: `sha256-${'A'.repeat(43)}`, sig: 'A'.repeat(86) };

/** ext = {p: 'a' * n} canonicalizes to `{"p":"aaa"}` = 8 + n bytes. */
const extOfSize = (bytes: number): Json => ({ p: 'a'.repeat(bytes - 8) });
const critMembers = (n: number): string[] => Array.from({ length: n }, (_, i) => `x-feat-${i}`);
const critExt = (names: string[]): Json => ({ stream: 'pub', crit: names, ...Object.fromEntries(names.map((m) => [m, 1])) });

/** Pad length that makes the SIGNED envelope exactly 262144 bytes (ASCII only, so JCS length == stableStringify length). */
function exactPadLength(draft: EnvelopeDraft): number {
  const probe = { ...draft, payload: { pad: '' }, ...SIG_AND_CID_PLACEHOLDER };
  return MAX_ENVELOPE_WIRE_BYTES - utf8(stableStringify(probe)).length;
}

/* ---------------------------------------------------------------- sign */
export function buildBoundarySignVectors(corpus: ConformanceCorpus): SignVector[] {
  const out: SignVector[] = [];
  const root = goldenEnvelope(corpus, 'rootSigned');
  const key = (): Uint8Array => goldenSeed(corpus, 'rootSigned');
  const base = (): Json => ({ ...draftOf(root) });
  const pad = exactPadLength(draftOf(root));
  const add = (name: string, mod: (d: Json) => unknown, expect: Expect): void => {
    out.push({ name, draft: () => mod(base()) as EnvelopeDraft, secretKey: key, expect });
  };

  // createdAt / seq / prev strictness (see header)
  add('sign/accept/createdAt-offset', (d) => ({ ...d, createdAt: '2026-11-04T10:00:00+01:00' }), 'ok');
  add('sign/accept/createdAt-no-millis', (d) => ({ ...d, createdAt: '2026-11-04T10:00:00Z' }), 'ok');
  add('sign/reject/createdAt-empty', (d) => ({ ...d, createdAt: '' }), 'PORT_ENVELOPE_INVALID');
  add('sign/reject/createdAt-number', (d) => ({ ...d, createdAt: 1730714400000 }), 'PORT_ENVELOPE_INVALID');
  add('sign/accept/seq-max-safe', (d) => ({ ...d, seq: Number.MAX_SAFE_INTEGER }), 'ok');
  add('sign/reject/seq-negative', (d) => ({ ...d, seq: -1 }), 'PORT_ENVELOPE_INVALID');
  add('sign/reject/seq-string', (d) => ({ ...d, seq: '1' }), 'PORT_ENVELOPE_INVALID');
  add('sign/accept/prev-cid', (d) => ({ ...d, seq: 2, prev: `sha256-${'B'.repeat(43)}` }), 'ok');
  // members are signed exactly as given (no trim, no normalisation); `cid`/`sig` are only special at the TOP level
  add('sign/accept/type-with-spaces', (d) => ({ ...d, type: ' t ' }), 'ok');
  add('sign/accept/payload-with-cid-sig-keys', (d) => ({ ...d, payload: { cid: 'x', sig: 'y', n: { cid: 1 } } }), 'ok');
  add('sign/reject/prev-object', (d) => ({ ...d, prev: {} }), 'PORT_ENVELOPE_INVALID');
  add('sign/reject/prev-boolean', (d) => ({ ...d, prev: false }), 'PORT_ENVELOPE_INVALID');

  // unknown top-level members: refused, never silently dropped from the signed bytes
  add('sign/reject/unknown-top-level-key', (d) => ({ ...d, extra: 1 }), 'PORT_ENVELOPE_INVALID');
  add('sign/reject/unknown-top-level-key-undefined', (d) => ({ ...d, note: undefined }), 'PORT_ENVELOPE_INVALID');

  // size: signed envelope is capped at 262144 bytes INCLUDING the ,"sig":"<86>" overhead (+95 B)
  add('sign/accept/max-size-exact', (d) => ({ ...d, payload: { pad: 'a'.repeat(pad) } }), 'ok');
  add('sign/reject/max-size-plus-1', (d) => ({ ...d, payload: { pad: 'a'.repeat(pad + 1) } }), 'PORT_LIMIT_EXCEEDED');

  // ext rules on a DRAFT are a caller bug (PORT_INVALID_INPUT); the same rules on the wire are PORT_EXT_REJECTED
  add('sign/accept/ext-boundary-4096', (d) => ({ ...d, ext: extOfSize(MAX_EXT_CANONICAL_BYTES) }), 'ok');
  add('sign/accept/ext-crit-16', (d) => ({ ...d, ext: critExt(critMembers(16)) }), 'ok');
  add('sign/reject/ext-null', (d) => ({ ...d, ext: null }), 'PORT_INVALID_INPUT');
  add('sign/reject/ext-array', (d) => ({ ...d, ext: [] }), 'PORT_INVALID_INPUT');
  add('sign/reject/ext-oversize', (d) => ({ ...d, ext: extOfSize(MAX_EXT_CANONICAL_BYTES + 1) }), 'PORT_INVALID_INPUT');
  add('sign/reject/ext-crit-empty', (d) => ({ ...d, ext: { stream: 'pub', crit: [] } }), 'PORT_INVALID_INPUT');
  add('sign/reject/ext-crit-duplicate', (d) => ({ ...d, ext: { stream: 'pub', crit: ['a', 'a'], a: 1 } }), 'PORT_INVALID_INPUT');
  add('sign/reject/ext-crit-over-16', (d) => ({ ...d, ext: critExt(critMembers(17)) }), 'PORT_INVALID_INPUT');
  add('sign/reject/ext-crit-non-string-member', (d) => ({ ...d, ext: { stream: 'pub', crit: [1] } }), 'PORT_INVALID_INPUT');
  add('sign/reject/ext-crit-not-array', (d) => ({ ...d, ext: { stream: 'pub', crit: 'a', a: 1 } }), 'PORT_INVALID_INPUT');
  add('sign/reject/ext-crit-missing-target', (d) => ({ ...d, ext: { stream: 'pub', crit: ['zz'] } }), 'PORT_INVALID_INPUT');
  return out;
}

/* ---------------------------------------------------------------- did:key syntax */
export function buildBoundaryDidDecodeVectors(corpus: ConformanceCorpus): DidDecodeVector[] {
  const did = goldenKey(corpus, 'rootSigned').did;
  const z = did.slice('did:key:'.length);
  const reject: [string, string][] = [
    ['fragment', `${did}#${z}`],
    ['trailing-newline', `${did}\n`],
    ['uppercase-prefix', `DID:KEY:${z}`],
    ['leading-space', ` ${did}`],
    // only multibase 'z' (base58btc) is supported; method and suffix are exact
    ['multibase-base64url', `did:key:u${z.slice(1)}`],
    ['multibase-base16', `did:key:f${z.slice(1)}`],
    ['multibase-base58flickr', `did:key:Z${z.slice(1)}`],
    ['mixed-case-method', `did:KEY:${z}`],
    ['trailing-slash', `${did}/`],
    ['query', `${did}?a=1`],
  ];
  return reject.map(([n, d]) => ({ name: `did/reject/decode-${n}`, did: d, expect: 'PORT_DID_UNSUPPORTED' as const }));
}

/* ---------------------------------------------------------------- verify */
export function buildBoundaryVerifyVectors(corpus: ConformanceCorpus, helper: ProtocolPort): VerifyVector[] {
  const out: VerifyVector[] = [];
  const R = goldenEnvelope(corpus, 'rootSigned');
  const D = goldenEnvelope(corpus, 'deviceSigned');
  const rootSeed = (): Uint8Array => goldenSeed(corpus, 'rootSigned');
  const add = (name: string, wire: () => Promise<string | Uint8Array>, expect: Expect, extra: Partial<VerifyVector> = {}): void => {
    out.push({ name, wire, expect, ...extra });
  };
  const edit = (e: typeof R, fn: (c: Json) => void): (() => Promise<string>) => async () => {
    const c = asJson(e);
    fn(c);
    return JSON.stringify(c);
  };
  const signedBy = (draft: () => EnvelopeDraft, seed: () => Uint8Array = rootSeed): (() => Promise<string>) => async () => {
    const s = await helper.signEnvelope(draft(), seed());
    if (!s.ok) throw new Error(`helper signEnvelope failed: ${s.error.code}`);
    return JSON.stringify(s.value);
  };
  const draftWith = (mod: (d: Json) => Json): (() => EnvelopeDraft) => () => mod({ ...draftOf(R) }) as unknown as EnvelopeDraft;
  const stale = (name: string, mod: (c: Json) => void, expect: Expect, opts?: Partial<VerifyVector>): void => add(name, edit(R, mod), expect, opts);

  // ext rules: wire-side verdicts (PORT_EXT_REJECTED), checked BEFORE version/structure/cid, so a stale cid is fine
  stale('verify/ext-null', (c) => { c['ext'] = null; }, 'PORT_EXT_REJECTED');
  stale('verify/ext-string', (c) => { c['ext'] = 'x'; }, 'PORT_EXT_REJECTED');
  stale('verify/ext-array', (c) => { c['ext'] = []; }, 'PORT_EXT_REJECTED');
  stale('verify/ext-number', (c) => { c['ext'] = 5; }, 'PORT_EXT_REJECTED');
  stale('verify/ext-oversize-4097', (c) => { c['ext'] = extOfSize(MAX_EXT_CANONICAL_BYTES + 1); }, 'PORT_EXT_REJECTED');
  stale('verify/ext-crit-empty', (c) => { c['ext'] = { stream: 'pub', crit: [] }; }, 'PORT_EXT_REJECTED');
  stale('verify/ext-crit-duplicate', (c) => { c['ext'] = { stream: 'pub', crit: ['a', 'a'], a: 1 }; }, 'PORT_EXT_REJECTED', { opts: { understoodExt: ['a'] } });
  stale('verify/ext-crit-over-16', (c) => { c['ext'] = critExt(critMembers(17)); }, 'PORT_EXT_REJECTED', { opts: { understoodExt: critMembers(17) } });
  stale('verify/ext-crit-non-string-member', (c) => { c['ext'] = { stream: 'pub', crit: [1] }; }, 'PORT_EXT_REJECTED');
  stale('verify/ext-crit-empty-string-member', (c) => { c['ext'] = { stream: 'pub', crit: [''], '': 1 }; }, 'PORT_EXT_REJECTED', { opts: { understoodExt: [''] } });
  stale('verify/ext-crit-not-array', (c) => { c['ext'] = { stream: 'pub', crit: 'a', a: 1 }; }, 'PORT_EXT_REJECTED');
  stale('verify/ext-crit-missing-target', (c) => { c['ext'] = { stream: 'pub', crit: ['zz'] }; }, 'PORT_EXT_REJECTED', { opts: { understoodExt: ['zz'] } });
  stale('verify/order/ext-before-version', (c) => { c['ext'] = 'x'; c['v'] = 2; }, 'PORT_EXT_REJECTED');

  // ext boundaries that must be ACCEPTED (signed through the helper)
  add('verify/ext-boundary-4096', signedBy(draftWith((d) => ({ ...d, ext: extOfSize(MAX_EXT_CANONICAL_BYTES) }))), 'ok');
  add('verify/ext-crit-16-members', signedBy(draftWith((d) => ({ ...d, ext: critExt(critMembers(16)) }))), 'ok', { opts: { understoodExt: critMembers(16) } });

  // createdAt / seq / prev: structure verdicts are NOT_CANONICAL; RFC 3339 forms are accepted (see header for what is unpinned)
  stale('tamper/createdAt-number', (c) => { c['createdAt'] = 1730714400000; }, 'PORT_ENVELOPE_INVALID');
  stale('tamper/createdAt-empty', (c) => { c['createdAt'] = ''; }, 'PORT_ENVELOPE_INVALID');
  stale('tamper/seq-string', (c) => { c['seq'] = '1'; }, 'PORT_ENVELOPE_INVALID');
  stale('tamper/seq-negative', (c) => { c['seq'] = -1; }, 'PORT_ENVELOPE_INVALID');
  stale('tamper/seq-fraction', (c) => { c['seq'] = 1.5; }, 'PORT_ENVELOPE_INVALID');
  stale('tamper/prev-object', (c) => { c['prev'] = {}; }, 'PORT_ENVELOPE_INVALID');
  stale('tamper/prev-boolean', (c) => { c['prev'] = false; }, 'PORT_ENVELOPE_INVALID');
  add('verify/createdAt/rfc3339-offset', signedBy(draftWith((d) => ({ ...d, createdAt: '2026-11-04T10:00:00+01:00' }))), 'ok');
  add('verify/createdAt/rfc3339-no-millis', signedBy(draftWith((d) => ({ ...d, createdAt: '2026-11-04T10:00:00Z' }))), 'ok');
  add('verify/seq/max-safe-integer', signedBy(draftWith((d) => ({ ...d, seq: Number.MAX_SAFE_INTEGER }))), 'ok');
  add('verify/prev/cid-format', signedBy(draftWith((d) => ({ ...d, seq: 2, prev: `sha256-${'B'.repeat(43)}` }))), 'ok');

  // did:key SYNTAX on the wire: rejected at the did step (before cid), so the stale cid does not matter
  const z = (did: string): string => did.slice('did:key:'.length);
  stale('tamper/author-did-fragment', (c) => { c['author'] = `${R.author}#${z(R.author)}`; }, 'PORT_DID_UNSUPPORTED');
  stale('tamper/author-did-trailing-newline', (c) => { c['author'] = `${R.author}\n`; }, 'PORT_DID_UNSUPPORTED');
  stale('tamper/author-did-uppercase-prefix', (c) => { c['author'] = `DID:KEY:${z(R.author)}`; }, 'PORT_DID_UNSUPPORTED');
  const signerOfD = String((D.ext as Json | undefined)?.['signerKey'] ?? '');
  add('tamper/signerKey-did-fragment', edit(D, (c) => { (c['ext'] as Json)['signerKey'] = `${signerOfD}#${z(signerOfD)}`; }), 'PORT_DID_UNSUPPORTED');

  // size boundary: exactly 262144 B accepted; one byte more rejected before any hash/signature work
  const pad = exactPadLength(draftOf(R));
  const maxWire = signedBy(draftWith((d) => ({ ...d, payload: { pad: 'a'.repeat(pad) } })));
  add('verify/boundary/max-size-exact', async () => {
    const wire = await maxWire();
    if (utf8(wire).length !== MAX_ENVELOPE_WIRE_BYTES) throw new Error(`boundary derivation off: wire is ${utf8(wire).length} bytes, expected ${MAX_ENVELOPE_WIRE_BYTES}`);
    return wire;
  }, 'ok');
  add('verify/strict/oversize-plus-1', async () => {
    const c = JSON.parse(await maxWire()) as Json;
    (c['payload'] as Json)['pad'] = `${String((c['payload'] as Json)['pad'])}a`;
    const wire = JSON.stringify(c);
    if (utf8(wire).length !== MAX_ENVELOPE_WIRE_BYTES + 1) throw new Error('oversize-plus-1 derivation off');
    return wire;
  }, 'PORT_LIMIT_EXCEEDED');

  // unknown top-level member covered by cid and signature: accepted (JCS covers the whole envelope). Signed here
  // WITHOUT the port (port.signEnvelope refuses such drafts): cid via helper.cidOf, signature via security Ed25519.
  add('verify/unknown-top-level-field-signed', async () => {
    const unsigned: Json = { ...draftOf(R), extra: { k: 1 } };
    const cid = await helper.cidOf(unsigned);
    if (!cid.ok) throw new Error(`helper cidOf failed: ${cid.error.code}`);
    const body: Json = { ...unsigned, cid: cid.value };
    const m = await helper.canonicalize(body);
    if (!m.ok) throw new Error(`helper canonicalize failed: ${m.error.code}`);
    return JSON.stringify({ ...body, sig: encodeBase64url(ed25519Sign(m.value, rootSeed())) });
  }, 'ok', { expectValue: { author: R.author, signerKey: R.author, signerIsAuthor: true } });

  // signerKey that names the author itself: signerKey is reported as given and the author IS authenticated
  add(
    'verify/signer-key-equals-author',
    signedBy(draftWith((d) => ({ ...d, ext: { stream: 'pub', signerKey: R.author } }))),
    'ok',
    { expectValue: { author: R.author, signerKey: R.author, signerIsAuthor: true } },
  );

  // AUTHOR IS A CLAIM: another key signs with author = the root did and ext.signerKey = its own did. Verification is ok,
  // `author` is the victim, and signerIsAuthor tells the app the author was NOT authenticated by this signature.
  const attacker = goldenKey(corpus, 'relaySigned');
  add(
    'verify/impersonation/author-claim-not-authenticated',
    signedBy(draftWith((d) => ({ ...d, ext: { stream: 'pub', signerKey: attacker.did } })), () => goldenSeed(corpus, 'relaySigned')),
    'ok',
    { expectValue: { author: R.author, signerKey: attacker.did, signerIsAuthor: false } },
  );
  return out;
}
