import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import fc from 'fast-check';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parse as parseYaml } from 'yaml';
import { createLogger, createMetricsRegistry, createRingBufferSink, createSystemClock, unwrap } from '@classrup/kernel';
import {
  ED25519_ORDER,
  decodeBase64url,
  ed25519GetPublicKey,
  ed25519Sign,
  ed25519VerifyStrict,
  ed25519VerifyStrictAsync,
  encodeBase64url,
  sha256,
  sha256Base64url,
  verify as verifySecurityEnvelope,
} from '@classrup/security';
import {
  MAX_CRIT_ITEMS,
  MAX_EXT_BYTES,
  MAX_PROTOCOL_ENVELOPE_BYTES,
  MAX_PROTOCOL_ENVELOPE_DEPTH,
  NONCE_TTL_SEC,
  RELAY_REQUEST_TAG,
  REQUEST_WINDOW_SEC,
  buildRfc9421SignatureBase,
  canonicalize,
  cidOf,
  computeContentDigest,
  createInMemoryNonceStore,
  createRelaySigningService,
  didKeyDecode,
  didKeyEncode,
  federationCryptoOps,
  federationSignatureErrors,
  jcs,
  parseStrict,
  signProtocolEnvelope,
  signRequest,
  verifyProtocolEnvelope,
  verifyProtocolEnvelopeAsync,
  verifyRequest,
  type ProtocolEnvelope,
  type ProtocolEnvelopeDraft,
} from './index.ts';

const ROOT = join(import.meta.dirname, '..', '..', '..', '..', '..');
const FED_SIG_DIR = import.meta.dirname;
const SEC_SIG_DIR = join(ROOT, 'packages/security/src/cryptography/signatures');

const rfc8785 = JSON.parse(readFileSync(join(ROOT, 'tests/fixtures/federation/rfc8785.json'), 'utf8')) as {
  vectors: { name: string; inputJson: string; expectedCanonical: string; expectedHex?: string }[];
  numberSamples: { ieee754Hex: string; expected: string }[];
};
const rfc8032 = JSON.parse(readFileSync(join(ROOT, 'tests/fixtures/federation/rfc8032.json'), 'utf8')) as {
  vectors: { name: string; secretKey: string; publicKey: string; messageHex: string; signature: string }[];
  malleableVectors: { name: string; publicKey: string; messageHex: string; signature: string }[];
  smallOrderPublicKeys: string[];
};
const rfc9421 = JSON.parse(readFileSync(join(ROOT, 'tests/fixtures/federation/rfc9421.json'), 'utf8')) as {
  appendixB26: {
    keyid: string;
    secretKeyBase64url: string;
    publicKeyBase64url: string;
    method: string;
    targetUri: string;
    headers: Record<string, string>;
    coveredComponents: string[];
    created: number;
    signatureInput: string;
    signatureBase: string;
    signature: string;
  };
  rfc9530ContentDigest: { emptyBodyDigest: string; sampleJsonBody: string; sampleJsonDigest: string };
  classrupDeviceRequest: {
    seedHex: string;
    keyid: string;
    nowMs: number;
    method: string;
    targetUri: string;
    nonce: string;
    body: string;
    contentDigest: string;
    signatureInput: string;
    signature: string;
  };
};
const golden = JSON.parse(readFileSync(join(ROOT, 'tests/fixtures/federation/envelope-golden.json'), 'utf8')) as {
  clock: string;
  keys: {
    root: { seedHex: string; publicKeyBase64url: string; did: string };
    device: { seedHex: string; publicKeyBase64url: string; did: string; kid: string };
    relay: { seedHex: string; publicKeyBase64url: string; did: string };
  };
  federationEnvelopes: {
    rootSigned: ProtocolEnvelope;
    deviceSigned: ProtocolEnvelope;
    relaySigned: ProtocolEnvelope;
  };
};

const hexToBytes = (hex: string): Uint8Array => {
  if (hex.length === 0) return new Uint8Array(0);
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
};
const bytesToHex = (bytes: Uint8Array): string => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');

const FIXED_NOW_ISO = '2026-11-04T10:00:00.000Z';
const FIXED_NOW_MS = Date.parse(FIXED_NOW_ISO);

const rootSeed = hexToBytes(golden.keys.root.seedHex);
const rootDid = golden.keys.root.did;
const devSeed = hexToBytes(golden.keys.device.seedHex);
const devDid = golden.keys.device.did;
const relaySeed = hexToBytes(golden.keys.relay.seedHex);
const relayDid = golden.keys.relay.did;

function makeDraft(overrides: Partial<ProtocolEnvelopeDraft> = {}): ProtocolEnvelopeDraft {
  return {
    v: 1,
    type: 'classrup.bazaar.listing/v1',
    author: rootDid,
    createdAt: FIXED_NOW_ISO,
    seq: 1,
    prev: null,
    payload: { title: 'Bike', amountMinor: '4500', currency: 'EUR' },
    ext: { stream: 'pub', audience: 'public' },
    ...overrides,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('F11.S01.M03 Envelope & HTTP Signatures (PS-085)', () => {
  it('TEST-PS-085-09.T01 runs all RFC 8785 test vectors through canonicalize 5.1.0', () => {
    for (const v of rfc8785.vectors) {
      const parsed = JSON.parse(v.inputJson) as unknown;
      const bytes = canonicalize(parsed);
      expect(new TextDecoder().decode(bytes), v.name).toBe(v.expectedCanonical);
      if (v.expectedHex) expect(bytesToHex(bytes)).toBe(v.expectedHex);
    }
    for (const s of rfc8785.numberSamples) {
      const b = hexToBytes(s.ieee754Hex);
      const num = new DataView(b.buffer, b.byteOffset, b.byteLength).getFloat64(0, false);
      expect(jcs(num)).toBe(s.expected);
    }
  });

  it('TEST-PS-085-09.T02 verifies RFC 8032 section 7.1 sign and verify vectors with 32-byte keys and 64-byte signatures', async () => {
    for (const v of rfc8032.vectors) {
      const sk = hexToBytes(v.secretKey);
      const pk = hexToBytes(v.publicKey);
      const msg = hexToBytes(v.messageHex);
      expect(sk.length).toBe(32);
      expect(pk.length).toBe(32);

      const rawSig = federationCryptoOps.ed25519Sign(msg, sk);
      expect(bytesToHex(rawSig)).toBe(v.signature);
      expect(rawSig.length).toBe(64);
      expect(federationCryptoOps.ed25519VerifyStrict(rawSig, msg, pk)).toBe(true);
      expect(await federationCryptoOps.ed25519VerifyStrictAsync(rawSig, msg, pk)).toBe(true);

      const author = unwrap(didKeyEncode(pk));
      const env = unwrap(signProtocolEnvelope(makeDraft({ author, payload: { msgHex: v.messageHex } }), sk));
      expect(decodeBase64url(env.sig, 64).length).toBe(64);
      expect(verifyProtocolEnvelope(env).ok).toBe(true);
      expect((await verifyProtocolEnvelopeAsync(env)).ok).toBe(true);
    }

    for (const mv of rfc8032.malleableVectors) {
      const sig = hexToBytes(mv.signature);
      const msg = hexToBytes(mv.messageHex);
      const pk = hexToBytes(mv.publicKey);
      expect(federationCryptoOps.ed25519VerifyStrict(sig, msg, pk)).toBe(false);
      expect(await federationCryptoOps.ed25519VerifyStrictAsync(sig, msg, pk)).toBe(false);
    }
  });

  it('TEST-PS-085-09.T03 proves sign-then-verify round trip, single-bit mutation rejection, and deterministic signing via property tests', () => {
    fc.assert(
      fc.property(
        fc.uint8Array({ minLength: 32, maxLength: 32 }),
        fc.stringMatching(/^[a-z0-9]{1,20}$/),
        fc.integer({ min: 1, max: 10000 }),
        fc.constantFrom('payload', 'cid', 'sig') as fc.Arbitrary<'payload' | 'cid' | 'sig'>,
        fc.integer({ min: 0, max: 5 }),
        (sk, title, seq, target, bitIdx) => {
          const pub = ed25519GetPublicKey(sk);
          const author = unwrap(didKeyEncode(pub));
          const draft = makeDraft({ author, seq, prev: seq === 1 ? null : golden.federationEnvelopes.rootSigned.cid, payload: { title } });
          const s1 = unwrap(signProtocolEnvelope(draft, sk));
          const s2 = unwrap(signProtocolEnvelope(draft, sk));
          expect(s1.sig).toBe(s2.sig);
          expect(s1.cid).toBe(s2.cid);

          const verified = verifyProtocolEnvelope(s1);
          expect(verified.ok).toBe(true);
          if (verified.ok) {
            expect(verified.value.cid).toBe(s1.cid);
            expect(verified.value.author).toBe(author);
            expect(verified.value.signerKey).toBe(author);
          }

          // Flip a bit in payload, cid, or sig and verify via strict JSON wire parsing
          const mutated: Record<string, unknown> = structuredClone(s1);
          if (target === 'payload') {
            mutated['payload'] = { title: title + '!' };
            const r = verifyProtocolEnvelope(JSON.stringify(mutated));
            expect(r.ok).toBe(false);
            if (!r.ok) expect(r.error.code).toBe('FEDERATION_CID_MISMATCH');
          } else if (target === 'cid') {
            const cBytes = decodeBase64url(s1.cid.slice('sha256-'.length), 32);
            cBytes[bitIdx % 32] = (cBytes[bitIdx % 32] ?? 0) ^ (1 << (bitIdx % 8));
            mutated['cid'] = `sha256-${encodeBase64url(cBytes)}`;
            const r = verifyProtocolEnvelope(JSON.stringify(mutated));
            expect(r.ok).toBe(false);
            if (!r.ok) expect(r.error.code).toBe('FEDERATION_CID_MISMATCH');
          } else {
            const sigBytes = decodeBase64url(s1.sig, 64);
            sigBytes[bitIdx % 64] = (sigBytes[bitIdx % 64] ?? 0) ^ (1 << (bitIdx % 8));
            mutated['sig'] = encodeBase64url(sigBytes);
            const r = verifyProtocolEnvelope(JSON.stringify(mutated));
            expect(r.ok).toBe(false);
            if (!r.ok) expect(r.error.code).toBe('FED_SIGNATURE_INVALID');
          }
        },
      ),
      { numRuns: 200, seed: 20261212 },
    );
  });

  it('CTR-FED-001:FED-2 TEST-PS-085-09.T04 rejects 63/65-byte sigs, padded base64, and 31-byte keys with documented codes', () => {
    const signed = unwrap(signProtocolEnvelope(makeDraft(), rootSeed));
    const sig63 = encodeBase64url(new Uint8Array(63));
    const sig65 = encodeBase64url(new Uint8Array(65));
    const padded = `${signed.sig}==`;

    for (const badSig of [sig63, sig65, padded]) {
      const res = verifyProtocolEnvelope(JSON.stringify({ ...signed, sig: badSig }));
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.error.code).toBe('FED_SIGNATURE_INVALID');
    }

    const key31 = didKeyEncode(new Uint8Array(31));
    expect(key31.ok).toBe(false);
    if (!key31.ok) expect(key31.error.code).toBe('FEDERATION_DID_UNSUPPORTED');
  });

  it('TEST-PS-085-09.T05 rejects 262145-byte envelope, depth 33, lone surrogate, and 1e400 before any SHA-256 or Ed25519 call', () => {
    expect(MAX_PROTOCOL_ENVELOPE_BYTES).toBe(262144);
    expect(MAX_PROTOCOL_ENVELOPE_DEPTH).toBe(32);

    const hashSpy = vi.spyOn(federationCryptoOps, 'sha256');
    const verifySpy = vi.spyOn(federationCryptoOps, 'ed25519VerifyStrict');

    const baseJson = JSON.stringify(unwrap(signProtocolEnvelope(makeDraft({ payload: { pad: '' } }), rootSeed)));
    const padLen = MAX_PROTOCOL_ENVELOPE_BYTES + 1 - new TextEncoder().encode(baseJson).length;
    const hugeJson = baseJson.replace('"pad":""', `"pad":"${'a'.repeat(padLen)}"`);
    expect(new TextEncoder().encode(hugeJson).length).toBe(262145);

    // LOW-2: signProtocolEnvelope must enforce MAX_PROTOCOL_ENVELOPE_BYTES on the final signed envelope including sig,
    // and validate draft type/createdAt/seq/prev at sign time.
    const baseSigned = unwrap(signProtocolEnvelope(makeDraft({ payload: { pad: '' } }), rootSeed));
    const exactOverWithSigLen = MAX_PROTOCOL_ENVELOPE_BYTES + 1 - new TextEncoder().encode(JSON.stringify(baseSigned)).length;
    const signTooBig = signProtocolEnvelope(makeDraft({ payload: { pad: 'a'.repeat(exactOverWithSigLen) } }), rootSeed);
    expect(signTooBig.ok).toBe(false);
    if (!signTooBig.ok) expect(signTooBig.error.code).toBe('FEDERATION_ENVELOPE_NOT_CANONICALIZABLE');

    for (const badDraft of [
      makeDraft({ type: '' }),
      makeDraft({ createdAt: 'not-a-timestamp' }),
      makeDraft({ seq: 0 }),
      makeDraft({ seq: 1.5 }),
      makeDraft({ prev: 123 as never }),
    ]) {
      const badSign = signProtocolEnvelope(badDraft, rootSeed);
      expect(badSign.ok).toBe(false);
      if (!badSign.ok) expect(badSign.error.code).toBe('FEDERATION_ENVELOPE_NOT_CANONICALIZABLE');
    }

    let nested = '1';
    for (let i = 0; i < 32; i++) nested = `{"k":${nested}}`;
    const depth33Json = `{"v":1,"type":"t","author":"${rootDid}","createdAt":"${FIXED_NOW_ISO}","seq":1,"prev":null,"payload":${nested},"ext":{},"cid":"sha256-${'A'.repeat(43)}","sig":"${'A'.repeat(86)}"}`;
    const loneSurrogateJson = `{"v":1,"type":"t","author":"${rootDid}","createdAt":"${FIXED_NOW_ISO}","seq":1,"prev":null,"payload":{"s":"\\ud800"},"ext":{},"cid":"sha256-${'A'.repeat(43)}","sig":"${'A'.repeat(86)}"}`;
    const nonFiniteJson = `{"v":1,"type":"t","author":"${rootDid}","createdAt":"${FIXED_NOW_ISO}","seq":1,"prev":null,"payload":{"n":1e400},"ext":{},"cid":"sha256-${'A'.repeat(43)}","sig":"${'A'.repeat(86)}"}`;

    hashSpy.mockClear();
    verifySpy.mockClear();

    for (const badText of [hugeJson, depth33Json, loneSurrogateJson, nonFiniteJson]) {
      const res = verifyProtocolEnvelope(badText);
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.error.code).toBe('FEDERATION_ENVELOPE_NOT_CANONICALIZABLE');
    }

    expect(hashSpy).not.toHaveBeenCalled();
    expect(verifySpy).not.toHaveBeenCalled();
  });

  it('TEST-PS-085-09.T06 rejects secp256k1 (0xe7) and 31-byte did:key as author and ext.signerKey, and round-trips valid did:key', () => {
    const alphabet = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
    const encodeB58 = (bytes: Uint8Array): string => {
      let n = 0n;
      for (const b of bytes) n = n * 256n + BigInt(b);
      let t = '';
      while (n > 0n) { t = (alphabet[Number(n % 58n)] ?? '') + t; n /= 58n; }
      return `did:key:z${t}`;
    };
    const secpDid = encodeB58(new Uint8Array([0xe7, 0x01, ...new Uint8Array(33).fill(2)]));
    const shortDid = encodeB58(new Uint8Array([0xed, 0x01, ...new Uint8Array(31).fill(3)]));

    for (const badDid of [secpDid, shortDid]) {
      const dec = didKeyDecode(badDid);
      expect(dec.ok).toBe(false);
      if (!dec.ok) expect(dec.error.code).toBe('FEDERATION_DID_UNSUPPORTED');

      const signed = unwrap(signProtocolEnvelope(makeDraft(), rootSeed));
      const badAuthor = verifyProtocolEnvelope(JSON.stringify({ ...signed, author: badDid }));
      expect(badAuthor.ok).toBe(false);
      if (!badAuthor.ok) expect(badAuthor.error.code).toBe('FEDERATION_DID_UNSUPPORTED');

      const badSigner = verifyProtocolEnvelope(JSON.stringify({ ...signed, ext: { stream: 'pub', signerKey: badDid } }));
      expect(badSigner.ok).toBe(false);
      if (!badSigner.ok) expect(badSigner.error.code).toBe('FEDERATION_DID_UNSUPPORTED');
    }

    const pub = ed25519GetPublicKey(rootSeed);
    const encoded = unwrap(didKeyEncode(pub));
    expect(encoded).toBe(rootDid);
    expect(unwrap(didKeyDecode(encoded))).toEqual(pub);
  });

  it('TEST-PS-085-09.T07 rejects malleable signature where S is replaced by S + L', () => {
    const L = 2n ** 252n + 27742317777372353535851937790883648493n;
    const signed = unwrap(signProtocolEnvelope(makeDraft(), rootSeed));
    const sigBytes = decodeBase64url(signed.sig, 64);
    let sVal = 0n;
    for (let i = 31; i >= 0; i--) sVal = (sVal << 8n) | BigInt(sigBytes[32 + i] ?? 0);
    const nonCanon = sVal + L < 1n << 256n ? sVal + L : L;
    const mal = sigBytes.slice();
    let t = nonCanon;
    for (let i = 0; i < 32; i++) {
      mal[32 + i] = Number(t & 0xffn);
      t >>= 8n;
    }
    const res = verifyProtocolEnvelope(JSON.stringify({ ...signed, sig: encodeBase64url(mal) }));
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.code).toBe('FED_SIGNATURE_INVALID');
  });

  it('TEST-PS-085-09.T08 detects claimed cid tampering with FEDERATION_CID_MISMATCH and proves cid is signed', () => {
    const signed = unwrap(signProtocolEnvelope(makeDraft(), rootSeed));
    const { sig: _s, cid: _c, ...body } = signed;
    const handCid = `sha256-${sha256Base64url(canonicalize(body))}`;
    expect(handCid).toBe(signed.cid);
    expect(unwrap(cidOf(signed))).toBe(signed.cid);

    const badCid = signed.cid.slice(0, -1) + (signed.cid.endsWith('A') ? 'B' : 'A');
    const res = verifyProtocolEnvelope(JSON.stringify({ ...signed, cid: badCid }));
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.code).toBe('FEDERATION_CID_MISMATCH');

    // Re-signing after cid change yields a different signature (cid is signed)
    const unsignedModified = { ...body, cid: badCid };
    const resignedSig = encodeBase64url(ed25519Sign(canonicalize(unsignedModified), rootSeed));
    expect(resignedSig).not.toBe(signed.sig);
  });

  it('TEST-PS-085-09.T09 verifies RFC 9421 Appendix B.2.6 vector, Content-Digest, created window, nonce replay & 601s expiry, target-uri binding, and device key resolution', async () => {
    // 1. RFC 9421 Appendix B.2.6 Ed25519 vector
    const b26 = rfc9421.appendixB26;
    const sigParamsTail = b26.signatureInput.slice(b26.signatureInput.indexOf('('));
    const builtBase = unwrap(
      buildRfc9421SignatureBase(
        { method: b26.method, targetUri: b26.targetUri, headers: b26.headers },
        b26.coveredComponents,
        sigParamsTail,
      ),
    );
    expect(builtBase).toBe(b26.signatureBase);
    const b26SigB64 = b26.signature.replace(/^sig-b26=:/, '').replace(/:$/, '');
    const b26SigBytes = Uint8Array.from(atob(b26SigB64), (c) => c.charCodeAt(0));
    const b26Pub = decodeBase64url(b26.publicKeyBase64url, 32);
    expect(federationCryptoOps.ed25519VerifyStrict(b26SigBytes, new TextEncoder().encode(builtBase), b26Pub)).toBe(true);

    // 2. RFC 9530 Content-Digest
    expect(computeContentDigest('')).toBe(rfc9421.rfc9530ContentDigest.emptyBodyDigest);
    expect(computeContentDigest(rfc9421.rfc9530ContentDigest.sampleJsonBody)).toBe(rfc9421.rfc9530ContentDigest.sampleJsonDigest);

    // 3. ClassRup device & relay requests
    expect(REQUEST_WINDOW_SEC).toBe(300);
    expect(NONCE_TTL_SEC).toBe(600);
    const devPub = ed25519GetPublicKey(devSeed);
    const relayPub = ed25519GetPublicKey(relaySeed);
    const portableDocStub = new Map<string, { publicKey: Uint8Array; kind: 'device' | 'peer_relay' }>([
      [devDid, { publicKey: devPub, kind: 'device' }],
      ['relay:a.example#k1', { publicKey: relayPub, kind: 'peer_relay' }],
    ]);
    const resolveKey = (keyid: string) => portableDocStub.get(keyid) ?? null;

    const reqBase = {
      method: 'POST',
      targetUri: 'https://relay-a.example/fed/v1/inbox',
      body: JSON.stringify({ envelopes: [] }),
    };
    const signedHdrs = unwrap(signRequest(reqBase, devSeed, devDid, 'batch-001', FIXED_NOW_MS, { profile: 'device' }));
    const signedReq = { ...reqBase, headers: { ...signedHdrs } };
    const nonces = createInMemoryNonceStore();

    // 299 s old request verifies
    const ok299 = await verifyRequest(signedReq, resolveKey, nonces, FIXED_NOW_MS + 299_000, { profile: 'device' });
    expect(ok299.ok).toBe(true);
    if (ok299.ok) {
      expect(ok299.value).toEqual({ keyid: devDid, kind: 'device', tag: RELAY_REQUEST_TAG });
    }

    // Same (keyid, nonce) within 600 s fails as replay
    const replay = await verifyRequest(signedReq, resolveKey, nonces, FIXED_NOW_MS + 300_000, { profile: 'device' });
    expect(replay.ok).toBe(false);
    if (!replay.ok) {
      expect(replay.error.code).toBe('FEDERATION_REQUEST_SIGNATURE_INVALID');
      expect(replay.error.params['reason']).toBe('replay');
    }

    // Accepted again after 601 s (with fresh created window)
    const freshHdrs = unwrap(signRequest(reqBase, devSeed, devDid, 'batch-001', FIXED_NOW_MS + 601_000, { profile: 'device' }));
    const after601 = await verifyRequest({ ...reqBase, headers: freshHdrs }, resolveKey, nonces, FIXED_NOW_MS + 601_000, { profile: 'device' });
    expect(after601.ok).toBe(true);

    // 301 s old fails
    const stale301 = await verifyRequest(signedReq, resolveKey, createInMemoryNonceStore(), FIXED_NOW_MS + 301_000, { profile: 'device' });
    expect(stale301.ok).toBe(false);
    if (!stale301.ok) expect(stale301.error.code).toBe('FEDERATION_REQUEST_SIGNATURE_INVALID');

    // Wrong Content-Digest fails
    const badDigest = await verifyRequest(
      { ...signedReq, headers: { ...signedHdrs, 'Content-Digest': computeContentDigest('tampered') } },
      resolveKey,
      createInMemoryNonceStore(),
      FIXED_NOW_MS,
      { profile: 'device' },
    );
    expect(badDigest.ok).toBe(false);
    if (!badDigest.ok) expect(badDigest.error.code).toBe('FEDERATION_REQUEST_SIGNATURE_INVALID');

    // Unknown keyid fails
    const unkKey = await verifyRequest(signedReq, () => null, createInMemoryNonceStore(), FIXED_NOW_MS, { profile: 'device' });
    expect(unkKey.ok).toBe(false);
    if (!unkKey.ok) expect(unkKey.error.code).toBe('FEDERATION_REQUEST_SIGNATURE_INVALID');

    // Request signed for relay A replayed to relay B fails (@target-uri covers authority)
    const relayBReq = { ...signedReq, targetUri: 'https://relay-b.example/fed/v1/inbox' };
    const wrongTarget = await verifyRequest(relayBReq, resolveKey, createInMemoryNonceStore(), FIXED_NOW_MS, { profile: 'device' });
    expect(wrongTarget.ok).toBe(false);
    if (!wrongTarget.ok) expect(wrongTarget.error.code).toBe('FEDERATION_REQUEST_SIGNATURE_INVALID');
  });

  it('TEST-PS-085-09.T10 is pure, deterministic, and performs no network, filesystem, or event I/O', async () => {
    const files = readdirSync(FED_SIG_DIR).filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts'));
    for (const f of files) {
      const src = readFileSync(join(FED_SIG_DIR, f), 'utf8');
      expect(src).not.toMatch(/node:|fetch\(|XMLHttpRequest|sendBeacon|indexedDB/);
    }
    const draft = makeDraft();
    const a1 = signProtocolEnvelope(draft, rootSeed);
    const a2 = signProtocolEnvelope(draft, rootSeed);
    expect(a1).toEqual(a2);
    const v1 = verifyProtocolEnvelope(unwrap(a1));
    const v2 = verifyProtocolEnvelope(unwrap(a2));
    expect(v1).toEqual(v2);

    const req = { method: 'POST', targetUri: 'https://relay-a.example/fed/v1/inbox', body: '{}' };
    expect(signRequest(req, devSeed, devDid, 'n1', FIXED_NOW_MS, { profile: 'device' })).toEqual(
      signRequest(req, devSeed, devDid, 'n1', FIXED_NOW_MS, { profile: 'device' }),
    );
  });

  it('TEST-PS-085-09.T11 never leaks private key bytes in logs, metrics, or error JSON and documents did:key linkage', async () => {
    const sentinelKey = Uint8Array.from({ length: 32 }, (_, i) => 0xa0 + i);
    const sentinelHex = bytesToHex(sentinelKey);
    const sentinelB64 = encodeBase64url(sentinelKey);
    const metrics = createMetricsRegistry();
    const ring = createRingBufferSink(50);
    const logger = createLogger({ sink: ring.sink, clock: createSystemClock(), level: 'warn' });

    const signed = unwrap(signProtocolEnvelope(makeDraft(), sentinelKey));
    const errs = [
      verifyProtocolEnvelope(JSON.stringify({ ...signed, sig: 'bad' }), { observability: { metrics, logger, correlationId: 'c1' } }),
      verifyProtocolEnvelope(JSON.stringify({ ...signed, cid: `sha256-${'A'.repeat(43)}` }), { observability: { metrics, logger, correlationId: 'c2' } }),
      verifyProtocolEnvelope(JSON.stringify({ ...signed, author: 'did:key:invalid' }), { observability: { metrics, logger, correlationId: 'c3' } }),
      verifyProtocolEnvelope('{"a":1,"a":2}', { observability: { metrics, logger, correlationId: 'c4' } }),
    ];
    for (const e of errs) {
      expect(e.ok).toBe(false);
      const serialized = JSON.stringify(e);
      expect(serialized).not.toContain(sentinelHex);
      expect(serialized).not.toContain(sentinelB64);
    }
    const allLogs = ring.exportJsonl();
    expect(allLogs).not.toContain(sentinelHex);
    expect(allLogs).not.toContain(sentinelB64);
    expect(allLogs).not.toContain(signed.sig);

    const readme = readFileSync(join(ROOT, 'packages/federation/README.md'), 'utf8');
    expect(readme.toLowerCase()).toMatch(/did:key.*link|pseudonymous/);
  });

  it('TEST-PS-085-09.T12 meets 100-envelope verification performance budget (<= 2 ms per envelope, batch <= 250 ms) and exports metrics', async () => {
    const signed = unwrap(signProtocolEnvelope(makeDraft({ payload: { blob: 'x'.repeat(3800) } }), rootSeed));
    const json = JSON.stringify(signed);
    const warmupMetrics = createMetricsRegistry();
    const metrics = createMetricsRegistry();

    // Warm JIT (including observability metrics path and TurboFan tier-up) before steady-state benchmark
    for (let i = 0; i < 30; i++) {
      expect(verifyProtocolEnvelope(json, { observability: { metrics: warmupMetrics } }).ok).toBe(true);
      expect((await verifyProtocolEnvelopeAsync(json, { observability: { metrics: warmupMetrics } })).ok).toBe(true);
    }

    // Use threadCpuUsage when available so sibling Vitest pool:'threads' workers in the same process do not inflate CPU.
    const readCpu = typeof process.threadCpuUsage === 'function' ? process.threadCpuUsage.bind(process) : process.cpuUsage.bind(process);
    const asyncDurations: number[] = [];
    let asyncOk = 0;
    const cpuStart = readCpu();
    const batchStart = performance.now();
    for (let i = 0; i < 100; i++) {
      const t0 = performance.now();
      const res = await verifyProtocolEnvelopeAsync(json, { observability: { metrics } });
      asyncDurations.push(performance.now() - t0);
      if (res.ok) asyncOk++;
    }
    const batchMs = performance.now() - batchStart;
    const cpuDelta = readCpu(cpuStart);
    expect(asyncOk).toBe(100);
    const cpuPerEnvMs = (cpuDelta.user + cpuDelta.system) / 1000 / 100;
    asyncDurations.sort((a, b) => a - b);
    const asyncP50 = asyncDurations[Math.floor(asyncDurations.length * 0.5)] ?? 0;

    expect(asyncP50).toBeLessThanOrEqual(2);
    expect(cpuPerEnvMs).toBeLessThanOrEqual(2);
    expect(batchMs).toBeLessThanOrEqual(250);

    // Also confirm sync verifyProtocolEnvelope stays <= 2 ms per 4 KiB envelope.
    // Because sync verification runs 100% on the calling JS thread, thread CPU mean over 50 calls
    // measures true execution cost without OS runqueue preemption jitter from sibling Vitest workers.
    const syncDurations: number[] = [];
    let syncOk = 0;
    const syncCpuStart = typeof process.threadCpuUsage === 'function' ? process.threadCpuUsage() : null;
    for (let i = 0; i < 50; i++) {
      const t0 = performance.now();
      const res = verifyProtocolEnvelope(json, { observability: { metrics } });
      syncDurations.push(performance.now() - t0);
      if (res.ok) syncOk++;
    }
    if (syncCpuStart) {
      const syncCpuDelta = process.threadCpuUsage(syncCpuStart);
      const syncCpuPerEnvMs = (syncCpuDelta.user + syncCpuDelta.system) / 1000 / 50;
      expect(syncOk).toBe(50);
      expect(syncCpuPerEnvMs).toBeLessThanOrEqual(2);
    } else {
      expect(syncOk).toBe(50);
      syncDurations.sort((a, b) => a - b);
      expect(syncDurations[Math.floor(syncDurations.length * 0.5)] ?? 0).toBeLessThanOrEqual(2);
    }

    const prom = metrics.render();
    expect(prom).toContain('classrup_federation_signature_verify_total');
    expect(prom).toContain('classrup_federation_signature_verify_duration_ms');
  });

  it('TEST-PS-085-09.T13 verifies every PS-085 requirement in module.spec.yaml maps to a test ID and fixtures exist', () => {
    const specRaw = readFileSync(join(ROOT, '11_Federation/01_protocol/mod_signatures/module.spec.yaml'), 'utf8');
    const specDoc = parseYaml(specRaw) as {
      id: string;
      processes: Record<string, { requirements?: string[]; tests?: string[] }>;
    };
    expect(specDoc.id).toBe('F11.S01.M03');

    const testSrc = readFileSync(join(FED_SIG_DIR, 'signatures.test.ts'), 'utf8');
    const presentIds = new Set<string>();
    for (const m of testSrc.matchAll(/TEST-PS-085-09\.T\d\d/g)) presentIds.add(m[0]);

    const processKeys: [string, string][] = [
      ['01', 'domain_schema'],
      ['02', 'validation_rules'],
      ['03', 'workflow_state_machine'],
      ['04', 'commands_queries_events'],
      ['05', 'authorization_capabilities'],
      ['06', 'failure_recovery_idempotency'],
      ['07', 'privacy_retention_abuse'],
      ['08', 'observability_performance'],
      ['09', 'contract_and_acceptance_tests'],
      ['10', 'import_export_backup_rollback'],
    ];

    const testDefs = (specDoc.processes['contract_and_acceptance_tests']?.tests ?? []).map((row) =>
      row.split('|').map((s) => s.trim()),
    );
    let totalReqs = 0;
    for (const [pp, key] of processKeys) {
      const reqs = specDoc.processes[key]?.requirements ?? [];
      for (let i = 0; i < reqs.length; i++) {
        totalReqs++;
        const localReq = `${pp}.R${String(i + 1).padStart(2, '0')}`;
        const mapped = testDefs
          .filter(([, , cov]) => (cov ?? '').split(',').map((s) => s.trim()).includes(localReq))
          .map(([tid]) => `TEST-PS-085-09.${tid}`);
        expect(mapped.length, `Unmapped PS-085 requirement ${localReq}`).toBeGreaterThan(0);
        for (const tid of mapped) {
          expect(presentIds.has(tid), `Missing test case ${tid} for ${localReq}`).toBe(true);
        }
      }
    }
    expect(totalReqs).toBe(38);

    for (const f of ['rfc8785.json', 'rfc8032.json', 'rfc9421.json', 'envelope-golden.json']) {
      const p = join(ROOT, 'tests/fixtures/federation', f);
      expect(existsSync(p), `Missing fixture ${f}`).toBe(true);
      expect(readFileSync(p, 'utf8').length).toBeGreaterThan(10);
    }
  });

  it('TEST-PS-085-09.T14 verifies golden v=1 envelopes and rejects v=2 envelopes', () => {
    for (const env of [golden.federationEnvelopes.rootSigned, golden.federationEnvelopes.deviceSigned, golden.federationEnvelopes.relaySigned]) {
      const parsed = unwrap(parseStrict(JSON.stringify(env)));
      expect(verifyProtocolEnvelope(parsed).ok).toBe(true);
    }
    const v2 = { ...golden.federationEnvelopes.rootSigned, v: 2 };
    const v2Res = verifyProtocolEnvelope(JSON.stringify(v2));
    expect(v2Res.ok).toBe(false);
    if (!v2Res.ok) expect(v2Res.error.code).toBe('UNSUPPORTED_SCHEMA_VERSION');
  });

  it('TEST-PS-085-09.T15 verifies shared golden envelopes (root, device, relay) byte-equal to envelope-golden.json', () => {
    const { rootSigned, deviceSigned, relaySigned } = golden.federationEnvelopes;
    const reRoot = unwrap(signProtocolEnvelope({ v: rootSigned.v, type: rootSigned.type, author: rootSigned.author, createdAt: rootSigned.createdAt, seq: rootSigned.seq, prev: rootSigned.prev, payload: rootSigned.payload, ext: rootSigned.ext }, rootSeed));
    expect(reRoot.cid).toBe(rootSigned.cid);
    expect(reRoot.sig).toBe(rootSigned.sig);

    const reDev = unwrap(signProtocolEnvelope({ v: deviceSigned.v, type: deviceSigned.type, author: deviceSigned.author, createdAt: deviceSigned.createdAt, seq: deviceSigned.seq, prev: deviceSigned.prev, payload: deviceSigned.payload, ext: { stream: 'pub', audience: 'public' } }, devSeed, devDid));
    expect(reDev.cid).toBe(deviceSigned.cid);
    expect(reDev.sig).toBe(deviceSigned.sig);

    const reRelay = unwrap(signProtocolEnvelope({ v: relaySigned.v, type: relaySigned.type, author: relaySigned.author, createdAt: relaySigned.createdAt, seq: relaySigned.seq, prev: relaySigned.prev, payload: relaySigned.payload, ext: relaySigned.ext }, relaySeed));
    expect(reRelay.cid).toBe(relaySigned.cid);
    expect(reRelay.sig).toBe(relaySigned.sig);
  });

  it('TEST-PS-085-09.T16 rejects duplicate member seq before hashing and verifyProtocolEnvelope accepts only parseStrict output', () => {
    const signed = unwrap(signProtocolEnvelope(makeDraft(), rootSeed));
    const raw = JSON.stringify(signed);
    const dupRaw = raw.replace('"seq":1', '"seq":1,"seq":2');
    expect((JSON.parse(dupRaw) as Record<string, unknown>)['seq']).toBe(2);

    const hashSpy = vi.spyOn(federationCryptoOps, 'sha256');
    const parsed = parseStrict(dupRaw);
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.error.code).toBe('FEDERATION_ENVELOPE_NOT_CANONICALIZABLE');
    expect(hashSpy).not.toHaveBeenCalled();

    // Passing unparsed JSON.parse output directly to verifyProtocolEnvelope is rejected
    const rawObj = JSON.parse(raw);
    const unparsedRes = verifyProtocolEnvelope(rawObj as never);
    expect(unparsedRes.ok).toBe(false);
    if (!unparsedRes.ok) expect(unparsedRes.error.code).toBe('FEDERATION_ENVELOPE_NOT_CANONICALIZABLE');
  });

  it('TEST-PS-085-09.T17 encapsulates relay private key inside relay signing service handle', async () => {
    const relaySecret = Uint8Array.from({ length: 32 }, (_, i) => 0x50 + i);
    const secretHex = bytesToHex(relaySecret);
    const secretB64 = encodeBase64url(relaySecret);
    const svc = createRelaySigningService({ privateKey: relaySecret, keyId: 'relay:test#k1' });

    // Mutating caller's copy does not affect service
    relaySecret.fill(0);
    expect(JSON.stringify(svc)).not.toContain(secretHex);
    expect(JSON.stringify(svc)).not.toContain(secretB64);
    expect(JSON.stringify(svc.diagnostics())).not.toContain(secretHex);
    expect(JSON.stringify(svc.diagnostics())).not.toContain(secretB64);

    const env = unwrap(svc.signEnvelope(makeDraft({ author: relayDid, type: 'classrup.federation.relay_removal/v1' })));
    // Signed with relaySecret's key, so verify against svc's DID
    const svcDid = unwrap(didKeyEncode(svc.publicKey));
    const env2 = unwrap(svc.signEnvelope(makeDraft({ author: svcDid, type: 'classrup.federation.relay_removal/v1' })));
    expect(verifyProtocolEnvelope(env2).ok).toBe(true);
    expect(env.sig.length).toBe(86);

    const hdrs = unwrap(svc.signRequest({ method: 'POST', targetUri: 'https://relay-b.example/fed/v1/inbox', body: '{}' }, 'n-relay', FIXED_NOW_MS, { profile: 'relay' }));
    const vr = await verifyRequest(
      { method: 'POST', targetUri: 'https://relay-b.example/fed/v1/inbox', body: '{}', headers: hdrs },
      (k) => (k === 'relay:test#k1' ? { publicKey: svc.publicKey, kind: 'peer_relay' } : null),
      createInMemoryNonceStore(),
      FIXED_NOW_MS,
      { profile: 'relay' },
    );
    expect(vr.ok).toBe(true);
    expect(svc.diagnostics().signedEnvelopes).toBe(2);
    expect(svc.diagnostics().signedRequests).toBe(1);
  });

  it('TEST-PS-085-09.T18 makes zero network or telemetry calls while running verification and signing', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    const signed = unwrap(signProtocolEnvelope(makeDraft(), rootSeed));
    expect(verifyProtocolEnvelope(signed).ok).toBe(true);
    const hdrs = unwrap(signRequest({ method: 'POST', targetUri: 'https://relay-a.example/fed/v1/inbox', body: '{}' }, devSeed, devDid, 'n2', FIXED_NOW_MS, { profile: 'device' }));
    await verifyRequest({ method: 'POST', targetUri: 'https://relay-a.example/fed/v1/inbox', body: '{}', headers: hdrs }, () => ({ publicKey: ed25519GetPublicKey(devSeed), kind: 'device' }), createInMemoryNonceStore(), FIXED_NOW_MS, { profile: 'device' });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('TEST-PS-085-09.T19 resolves verification key from ext.signerKey when present, else author, and rejects mismatched signer', () => {
    const devSigned = unwrap(signProtocolEnvelope(makeDraft(), devSeed, devDid));
    const rDev = verifyProtocolEnvelope(devSigned);
    expect(rDev.ok).toBe(true);
    if (rDev.ok) expect(rDev.value).toEqual({ cid: devSigned.cid, author: rootDid, signerKey: devDid });

    const rootSigned = unwrap(signProtocolEnvelope(makeDraft(), rootSeed));
    const rRoot = verifyProtocolEnvelope(rootSigned);
    expect(rRoot.ok).toBe(true);
    if (rRoot.ok) expect(rRoot.value).toEqual({ cid: rootSigned.cid, author: rootDid, signerKey: rootDid });

    // signerKey set to devDid, but signature made by rootSeed
    const mismatchedDraft = makeDraft({ ext: { stream: 'pub', signerKey: devDid } });
    const fakeSigned = unwrap(signProtocolEnvelope(mismatchedDraft, rootSeed));
    const rMismatch = verifyProtocolEnvelope(fakeSigned);
    expect(rMismatch.ok).toBe(false);
    if (!rMismatch.ok) expect(rMismatch.error.code).toBe('FED_SIGNATURE_INVALID');
  });

  it('TEST-PS-085-09.T20 verifies the five envelope/signature error codes are defined only in F11.S01.M03', () => {
    const ownedCodes = [
      'FED_SIGNATURE_INVALID',
      'FEDERATION_REQUEST_SIGNATURE_INVALID',
      'FEDERATION_CID_MISMATCH',
      'FEDERATION_ENVELOPE_NOT_CANONICALIZABLE',
      'FEDERATION_DID_UNSUPPORTED',
    ];
    for (const c of ownedCodes) expect(federationSignatureErrors.has(c)).toBe(true);

    const specFiles: string[] = [];
    const walkSpecs = (dir: string): void => {
      for (const ent of readdirSync(dir, { withFileTypes: true })) {
        if (ent.name === 'node_modules' || ent.name === '.git' || ent.name === 'dist' || ent.name === 'target') continue;
        const p = join(dir, ent.name);
        if (ent.isDirectory()) walkSpecs(p);
        else if (ent.name === 'module.spec.yaml') specFiles.push(p);
      }
    };
    walkSpecs(ROOT);

    const owners = new Map<string, string[]>();
    for (const code of ownedCodes) owners.set(code, []);
    for (const f of specFiles) {
      const txt = readFileSync(f, 'utf8');
      // Check lines in `errors:` definitions (`"CODE | status | retry | meaning"`)
      for (const line of txt.split('\n')) {
        for (const code of ownedCodes) {
          if (new RegExp(`^\\s*-\\s*"?${code}\\s*\\|`).test(line)) {
            owners.get(code)!.push(f);
          }
        }
      }
    }
    for (const code of ownedCodes) {
      expect(owners.get(code), code).toEqual([join(ROOT, '11_Federation/01_protocol/mod_signatures/module.spec.yaml')]);
    }
  });

  it('TEST-PS-085-09.T21 enforces ext.crit understood check, preserves unknown non-critical ext byte-exact, and enforces 4096-byte & 16-crit limits before hashing', async () => {
    expect(MAX_EXT_BYTES).toBe(4096);
    expect(MAX_CRIT_ITEMS).toBe(16);

    // 1. ext.crit naming unknown member -> VALIDATION_FAILED (even when passed as STRICT_PARSED_ENVELOPE with omitted understoodExt: HIGH-2)
    const withCrit = unwrap(signProtocolEnvelope(makeDraft({ ext: { stream: 'pub', crit: ['escrowRef'], escrowRef: 'e1' } }), rootSeed));
    const critFail = verifyProtocolEnvelope(JSON.stringify(withCrit), { understoodExt: [] });
    expect(critFail.ok).toBe(false);
    if (!critFail.ok) expect(critFail.error.code).toBe('VALIDATION_FAILED');

    const omitSync = verifyProtocolEnvelope(withCrit);
    expect(omitSync.ok).toBe(false);
    if (!omitSync.ok) expect(omitSync.error.code).toBe('VALIDATION_FAILED');

    const omitAsync = await verifyProtocolEnvelopeAsync(withCrit);
    expect(omitAsync.ok).toBe(false);
    if (!omitAsync.ok) expect(omitAsync.error.code).toBe('VALIDATION_FAILED');

    const parsedByFirstReader = unwrap(parseStrict(JSON.stringify(withCrit), { understoodExt: ['escrowRef'] }));
    const verifyWithoutUnderstood = verifyProtocolEnvelope(parsedByFirstReader);
    expect(verifyWithoutUnderstood.ok).toBe(false);
    if (!verifyWithoutUnderstood.ok) expect(verifyWithoutUnderstood.error.code).toBe('VALIDATION_FAILED');

    // Passes when understood
    expect(verifyProtocolEnvelope(JSON.stringify(withCrit), { understoodExt: ['escrowRef'] }).ok).toBe(true);
    expect(verifyProtocolEnvelope(withCrit, { understoodExt: ['escrowRef'] }).ok).toBe(true);

    // 2. Unknown non-critical member preserved byte-exact with identical cid and signature
    const withNonCrit = unwrap(signProtocolEnvelope(makeDraft({ ext: { stream: 'pub', customExtra: { z: 1, a: 'keep' } } }), rootSeed));
    const parsedNonCrit = unwrap(parseStrict(JSON.stringify(withNonCrit), { understoodExt: [] }));
    const verNonCrit = unwrap(verifyProtocolEnvelope(parsedNonCrit));
    expect(verNonCrit.cid).toBe(withNonCrit.cid);
    expect(unwrap(cidOf(parsedNonCrit))).toBe(withNonCrit.cid);

    // 3. ext > 4096 bytes, absent crit member, and 17 crit names -> VALIDATION_FAILED before hashing
    const hashSpy = vi.spyOn(federationCryptoOps, 'sha256');
    const signedBase = unwrap(signProtocolEnvelope(makeDraft(), rootSeed));
    hashSpy.mockClear();

    const ext4097 = { big: 'a'.repeat(4097 - '{"big":""}'.length) };
    expect(canonicalize(ext4097).length).toBe(4097);
    const res4097 = parseStrict(JSON.stringify({ ...signedBase, ext: ext4097 }));
    expect(res4097.ok).toBe(false);
    if (!res4097.ok) expect(res4097.error.code).toBe('VALIDATION_FAILED');

    const resAbsent = parseStrict(JSON.stringify({ ...signedBase, ext: { crit: ['missingField'] } }), { understoodExt: ['missingField'] });
    expect(resAbsent.ok).toBe(false);
    if (!resAbsent.ok) expect(resAbsent.error.code).toBe('VALIDATION_FAILED');

    const names17 = Array.from({ length: 17 }, (_, i) => `c${i}`);
    const ext17: Record<string, unknown> = { crit: names17 };
    for (const n of names17) ext17[n] = 1;
    const res17 = parseStrict(JSON.stringify({ ...signedBase, ext: ext17 }), { understoodExt: names17 });
    expect(res17.ok).toBe(false);
    if (!res17.ok) expect(res17.error.code).toBe('VALIDATION_FAILED');

    expect(hashSpy).not.toHaveBeenCalled();
  });

  it('TEST-PS-085-09.T22 enforces device-to-relay tag classrup/relay-request/v1 & expires<=created+300 and relay-to-relay FED-10 profile', async () => {
    const devPub = ed25519GetPublicKey(devSeed);
    const relayPub = ed25519GetPublicKey(relaySeed);
    const resolveKey = (k: string) =>
      k === devDid ? { publicKey: devPub, kind: 'device' as const } : k === 'relay:a#k1' ? { publicKey: relayPub, kind: 'peer_relay' as const } : null;

    const req = { method: 'POST', targetUri: 'https://relay-a.example/fed/v1/inbox', body: '{"items":[]}' };

    // 1. Device request with tag and expires = created + 300 verifies
    const h300 = unwrap(signRequest(req, devSeed, devDid, 'n-300', FIXED_NOW_MS, { profile: 'device', expiresInSec: 300 }));
    expect(h300['Signature-Input']).toContain(`tag="${RELAY_REQUEST_TAG}"`);
    const v300 = await verifyRequest({ ...req, headers: h300 }, resolveKey, createInMemoryNonceStore(), FIXED_NOW_MS, { profile: 'device' });
    expect(v300.ok).toBe(true);

    // LOW-3: signRequest strips pre-existing case-insensitive content-digest before signing
    const hStrip = unwrap(
      signRequest(
        { ...req, headers: { 'content-digest': 'sha-256=:stale:', 'x-trace': '1' } },
        devSeed,
        devDid,
        'n-strip',
        FIXED_NOW_MS,
        { profile: 'device' },
      ),
    );
    const vStrip = await verifyRequest(
      { ...req, headers: { 'x-trace': '1', ...hStrip } },
      resolveKey,
      createInMemoryNonceStore(),
      FIXED_NOW_MS,
    );
    expect(vStrip.ok).toBe(true);

    // 2. expires = created + 301 rejected
    expect(signRequest(req, devSeed, devDid, 'n-301', FIXED_NOW_MS, { profile: 'device', expiresInSec: 301 }).ok).toBe(false);
    const createdSec = Math.floor(FIXED_NOW_MS / 1000);
    const digest = computeContentDigest(req.body);
    const badExpParams = `("@method" "@target-uri" "content-digest");created=${createdSec};expires=${createdSec + 301};keyid="${devDid}";nonce="n-301";alg="ed25519";tag="${RELAY_REQUEST_TAG}"`;
    const badExpBase = `"@method": POST\n"@target-uri": ${req.targetUri}\n"content-digest": ${digest}\n"@signature-params": ${badExpParams}`;
    const badExpSig = btoa(String.fromCharCode(...ed25519Sign(new TextEncoder().encode(badExpBase), devSeed)));
    const v301 = await verifyRequest(
      { ...req, headers: { 'Content-Digest': digest, 'Signature-Input': `sig1=${badExpParams}`, Signature: `sig1=:${badExpSig}:` } },
      resolveKey,
      createInMemoryNonceStore(),
      FIXED_NOW_MS,
      { profile: 'device' },
    );
    expect(v301.ok).toBe(false);
    if (!v301.ok) expect(v301.error.code).toBe('FEDERATION_REQUEST_SIGNATURE_INVALID');

    // MEDIUM-2: device request omitting expires is rejected even when options.profile is omitted
    const noExpDevParams = `("@method" "@target-uri" "content-digest");created=${createdSec};keyid="${devDid}";nonce="n-noexp";alg="ed25519";tag="${RELAY_REQUEST_TAG}"`;
    const noExpDevBase = `"@method": POST\n"@target-uri": ${req.targetUri}\n"content-digest": ${digest}\n"@signature-params": ${noExpDevParams}`;
    const noExpDevSig = btoa(String.fromCharCode(...ed25519Sign(new TextEncoder().encode(noExpDevBase), devSeed)));
    const vNoExpOmittedProfile = await verifyRequest(
      { ...req, headers: { 'Content-Digest': digest, 'Signature-Input': `sig1=${noExpDevParams}`, Signature: `sig1=:${noExpDevSig}:` } },
      resolveKey,
      createInMemoryNonceStore(),
      FIXED_NOW_MS,
    );
    expect(vNoExpOmittedProfile.ok).toBe(false);
    if (!vNoExpOmittedProfile.ok) expect(vNoExpOmittedProfile.error.code).toBe('FEDERATION_REQUEST_SIGNATURE_INVALID');

    // 3. Missing tag on device request rejected
    const noTagParams = `("@method" "@target-uri" "content-digest");created=${createdSec};expires=${createdSec + 300};keyid="${devDid}";nonce="n-notag";alg="ed25519"`;
    const noTagBase = `"@method": POST\n"@target-uri": ${req.targetUri}\n"content-digest": ${digest}\n"@signature-params": ${noTagParams}`;
    const noTagSig = btoa(String.fromCharCode(...ed25519Sign(new TextEncoder().encode(noTagBase), devSeed)));
    const vNoTag = await verifyRequest(
      { ...req, headers: { 'Content-Digest': digest, 'Signature-Input': `sig1=${noTagParams}`, Signature: `sig1=:${noTagSig}:` } },
      resolveKey,
      createInMemoryNonceStore(),
      FIXED_NOW_MS,
      { profile: 'device' },
    );
    expect(vNoTag.ok).toBe(false);
    if (!vNoTag.ok) expect(vNoTag.error.code).toBe('FEDERATION_REQUEST_SIGNATURE_INVALID');

    // 4. Expired expires (now > expires) rejected
    const vExpired = await verifyRequest({ ...req, headers: h300 }, resolveKey, createInMemoryNonceStore(), FIXED_NOW_MS + 301_000, { profile: 'device' });
    expect(vExpired.ok).toBe(false);
    if (!vExpired.ok) expect(vExpired.error.code).toBe('FEDERATION_REQUEST_SIGNATURE_INVALID');

    // 5. Relay-to-relay FED-10 request without tag verifies under relay profile
    const hRelay = unwrap(signRequest(req, relaySeed, 'relay:a#k1', 'n-fed10', FIXED_NOW_MS, { profile: 'relay' }));
    expect(hRelay['Signature-Input']).not.toContain('tag=');
    const vRelay = await verifyRequest({ ...req, headers: hRelay }, resolveKey, createInMemoryNonceStore(), FIXED_NOW_MS, { profile: 'relay' });
    expect(vRelay.ok).toBe(true);
    if (vRelay.ok) expect(vRelay.value).toEqual({ keyid: 'relay:a#k1', kind: 'peer_relay' });
  });

  it('TEST-PS-085-09.T23 confirms F16.S02.M03 and signing modules own no JCS/Ed25519/did:key implementations and rejects small-order/mixed-order keys identically sync & async', async () => {
    for (const f of readdirSync(SEC_SIG_DIR).filter((x) => x.endsWith('.ts') && !x.endsWith('.test.ts'))) {
      const src = readFileSync(join(SEC_SIG_DIR, f), 'utf8');
      expect(src).not.toMatch(/@noble\/|from\s+['"]canonicalize['"]|\.\.\/primitives/);
    }
    for (const f of readdirSync(FED_SIG_DIR).filter((x) => x.endsWith('.ts') && !x.endsWith('.test.ts'))) {
      const src = readFileSync(join(FED_SIG_DIR, f), 'utf8');
      expect(src).not.toMatch(/@noble\/|from\s+['"]canonicalize['"]/);
    }

    for (const smallHex of rfc8032.smallOrderPublicKeys) {
      const smallPub = hexToBytes(smallHex);
      const smallDid = unwrap(didKeyEncode(smallPub));
      const draft = makeDraft({ author: smallDid });
      const unsigned = { ...draft, cid: unwrap(cidOf(draft)) };
      const fakeSig = encodeBase64url(new Uint8Array([1, ...new Uint8Array(63)]));
      const wire = JSON.stringify({ ...unsigned, sig: fakeSig });
      const resSync = verifyProtocolEnvelope(wire);
      const resAsync = await verifyProtocolEnvelopeAsync(wire);
      expect(resSync.ok).toBe(false);
      expect(resAsync.ok).toBe(false);
      if (!resSync.ok) expect(resSync.error.code).toBe('FED_SIGNATURE_INVALID');
      if (!resAsync.ok) expect(resAsync.error.code).toBe('FED_SIGNATURE_INVALID');
    }

    // HIGH-1 sync vs async envelope parity for small-order R = T2 on prime-order rootDid and mixed-order A = P + T8
    const decodeScalarLE = (bytes: Uint8Array): bigint => {
      let s = 0n;
      for (let i = bytes.length - 1; i >= 0; i--) s = (s << 8n) | BigInt(bytes[i] ?? 0);
      return s;
    };
    const encodeScalarLE = (v: bigint): Uint8Array => {
      const out = new Uint8Array(32);
      let t = v;
      for (let i = 0; i < 32; i++) {
        out[i] = Number(t & 0xffn);
        t >>= 8n;
      }
      return out;
    };
    const rootHash = createHash('sha512').update(rootSeed).digest().subarray(0, 32);
    rootHash[0] = (rootHash[0] ?? 0) & 248;
    rootHash[31] = ((rootHash[31] ?? 0) & 127) | 64;
    const rootScalar = decodeScalarLE(rootHash);
    const rootPub = ed25519GetPublicKey(rootSeed);

    const T2 = hexToBytes('ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f');
    const rootDraft = makeDraft({ author: rootDid });
    const rootCid = unwrap(cidOf(rootDraft));
    const rootSignedBytes = canonicalize({ ...rootDraft, cid: rootCid });
    const kT2 = decodeScalarLE(
      createHash('sha512').update(new Uint8Array([...T2, ...rootPub, ...rootSignedBytes])).digest(),
    ) % ED25519_ORDER;
    const sT2 = (kT2 * rootScalar) % ED25519_ORDER;
    const sigT2 = encodeBase64url(new Uint8Array([...T2, ...encodeScalarLE(sT2)]));
    const wireT2 = JSON.stringify({ ...rootDraft, cid: rootCid, sig: sigT2 });
    expect(verifyProtocolEnvelope(wireT2).ok).toBe(false);
    expect((await verifyProtocolEnvelopeAsync(wireT2)).ok).toBe(false);

    // Mixed-order A = P + T8 (with deterministic P from rootSeed)
    const aMixedPub = hexToBytes('b502ff3d92e31d8190b4aa4ea0414005167fad089c4de9dac8a2fc850fed4f58');
    const aMixedDid = unwrap(didKeyEncode(aMixedPub));
    const mixedDraft = makeDraft({ author: aMixedDid });
    const mixedCid = unwrap(cidOf(mixedDraft));
    const mixedSignedBytes = canonicalize({ ...mixedDraft, cid: mixedCid });
    const sigFromRoot = ed25519Sign(mixedSignedBytes, rootSeed);
    const wireMixed = JSON.stringify({ ...mixedDraft, cid: mixedCid, sig: encodeBase64url(sigFromRoot) });
    expect(verifyProtocolEnvelope(wireMixed).ok).toBe(false);
    expect((await verifyProtocolEnvelopeAsync(wireMixed)).ok).toBe(false);
  });

  it('TEST-PS-130-09.T16 device-to-relay request verifies in F11.S01.M03, expires+301 is refused, and request body presented to F16 verify returns SECURITY_SIGNATURE_INVALID', async () => {
    const devPub = ed25519GetPublicKey(devSeed);
    const req = { method: 'POST', targetUri: 'https://relay-a.example/fed/v1/inbox', body: JSON.stringify({ batch: 1 }) };
    const hdrs = unwrap(signRequest(req, devSeed, devDid, 'n-t16', FIXED_NOW_MS, { profile: 'device', expiresInSec: 300 }));
    const vOk = await verifyRequest(
      { ...req, headers: hdrs },
      (k) => (k === devDid ? { publicKey: devPub, kind: 'device' } : null),
      createInMemoryNonceStore(),
      FIXED_NOW_MS,
      { profile: 'device' },
    );
    expect(vOk.ok).toBe(true);
    expect(signRequest(req, devSeed, devDid, 'n-t16-bad', FIXED_NOW_MS, { profile: 'device', expiresInSec: 301 }).ok).toBe(false);

    // Presenting request body or signature base to F16 verify returns SECURITY_SIGNATURE_INVALID
    const secRes = await verifySecurityEnvelope(
      JSON.parse(req.body),
      { expectedContext: 'classrup/consent/v1' },
      { status: 'active', publicKey: devPub, freshnessClass: 'fresh' },
      undefined,
      { now: FIXED_NOW_MS },
    );
    expect(secRes.accepted).toBe(false);
    expect(secRes.reason).toBe('SECURITY_SIGNATURE_INVALID');
  });

  it('fuzzes malformed RFC 9421 headers and enforces NonceStore cross-key replay protection (MEDIUM-1)', async () => {
    const devPub = ed25519GetPublicKey(devSeed);
    const resolveKey = (k: string) => (k === devDid ? { publicKey: devPub, kind: 'device' as const } : null);
    const req = { method: 'POST', targetUri: 'https://relay-a.example/fed/v1/inbox', body: '{"ok":true}' };

    await fc.assert(
      fc.asyncProperty(fc.string(), fc.string(), fc.string(), async (sigIn, sigHdr, digest) => {
        const res = await verifyRequest(
          { ...req, headers: { 'Signature-Input': sigIn, Signature: sigHdr, 'Content-Digest': digest } },
          resolveKey,
          createInMemoryNonceStore(),
          FIXED_NOW_MS,
          { profile: 'device' },
        );
        expect(res.ok).toBe(false);
        if (!res.ok) expect(res.error.code).toBe('FEDERATION_REQUEST_SIGNATURE_INVALID');
      }),
      { numRuns: 200, seed: 20261213 },
    );

    // MEDIUM-1: attacker flooding one keyid cannot evict an unexpired victim (keyid, nonce)
    const isolatedStore = createInMemoryNonceStore({ ttlMs: 600_000, maxEntries: 100 });
    expect(isolatedStore.checkAndInsert('victim-key', 'victim-nonce-1', FIXED_NOW_MS, FIXED_NOW_MS + 600_000)).toBe(true);
    for (let i = 0; i < 200; i++) {
      isolatedStore.checkAndInsert('attacker-key', `atk-${i}`, FIXED_NOW_MS + i, FIXED_NOW_MS + i + 600_000);
    }
    expect(isolatedStore.checkAndInsert('victim-key', 'victim-nonce-1', FIXED_NOW_MS + 300_000, FIXED_NOW_MS + 900_000)).toBe(false);
    expect(isolatedStore.checkAndInsert('victim-key', 'victim-nonce-2', FIXED_NOW_MS + 300_000, FIXED_NOW_MS + 900_000)).toBe(true);
    expect(isolatedStore.checkAndInsert('victim-key', 'victim-nonce-2', FIXED_NOW_MS + 300_001, FIXED_NOW_MS + 900_001)).toBe(false);

    // Performance at 10,000 live entries (no O(N^2) expiry scan)
    const bigStore = createInMemoryNonceStore({ ttlMs: 600_000, maxEntries: 10_000 });
    const tBigStart = performance.now();
    for (let i = 0; i < 10_500; i++) {
      bigStore.checkAndInsert(`k-${i % 20}`, `n-${i}`, FIXED_NOW_MS, FIXED_NOW_MS + 600_000);
    }
    expect(performance.now() - tBigStart).toBeLessThan(200);

    // NonceStore stress across expiry windows
    const store = createInMemoryNonceStore({ ttlMs: 600_000, maxEntries: 500 });
    let runIdx = 0;
    await fc.assert(
      fc.asyncProperty(fc.array(fc.stringMatching(/^[a-z0-9]{4,12}$/), { minLength: 20, maxLength: 80 }), async (noncesList) => {
        const runNowMs = FIXED_NOW_MS + runIdx++ * 601_000;
        const seen = new Set<string>();
        for (let i = 0; i < noncesList.length; i++) {
          const nonce = noncesList[i]!;
          const hdrs = unwrap(signRequest(req, devSeed, devDid, nonce, runNowMs, { profile: 'device' }));
          const res = await verifyRequest({ ...req, headers: hdrs }, resolveKey, store, runNowMs, { profile: 'device' });
          if (seen.has(nonce)) {
            expect(res.ok).toBe(false);
          } else {
            expect(res.ok).toBe(true);
            seen.add(nonce);
          }
        }
      }),
      { numRuns: 20, seed: 20261214 },
    );
  });

  it('handles __proto__ header key cleanly in signRequest without polluting prototypes', () => {
    const req = {
      method: 'POST',
      targetUri: 'https://relay.example/v1/test',
      body: '{}',
      headers: JSON.parse('{"__proto__":"polluted","x-ok":"1"}') as Record<string, string>,
    };
    const res = signRequest(req, devSeed, devDid, 'n-proto', FIXED_NOW_MS, { profile: 'device' });
    expect(res.ok).toBe(true);
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();
    expect(Object.prototype.toString.call({})).toBe('[object Object]');
  });
});

