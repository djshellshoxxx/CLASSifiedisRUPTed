// Legacy envelope (classrup.*/v1, hex cid) verify strictness. P1 remediation.
// Bug: verifyEnvelope used crypto.subtle.verify('Ed25519') => engine-dependent. Strict noble verifier
// (@classrup/security ed25519VerifyStrict) is the protocol-path policy. Vectors below are synthetic,
// pinned, generated offline (noble Point math) against the pre-fix signEnvelope/strictCanonicalJson.
// Platform WebCrypto verdicts on these vectors differ per Node major (see the ENGINE-CANARY block, the ONLY place engine behaviour is pinned).
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ED25519_ORDER,
  decodeBase64url,
  didFromPublicKey,
  ed25519GetPublicKey,
  ed25519Sign,
  ed25519VerifyStrict,
  encodeBase64url,
  publicKeyFromDid,
  type StatementSigner,
} from '@classrup/security';
import { signEnvelope, strictCanonicalJson, verifyEnvelope } from './envelope.ts';

const NOW = Date.parse('2026-11-09T12:00:00.000Z');
// Exact pin: substring 'Invalid signature' would also match 'Invalid signature encoding' (malformed sig, rejected before the signature check).
const INVALID_SIGNATURE = new Error('Invalid signature');
const enc = new TextEncoder();

const secretKey = Uint8Array.from({ length: 32 }, (_, i) => i);
const publicKey = ed25519GetPublicKey(secretKey);
const signer: StatementSigner = {
  principal: didFromPublicKey(publicKey),
  sign: async (bytes) => ed25519Sign(bytes, secretKey),
  lock() {},
};
const input = { type: 'classrup.test.divergence/v1', createdAt: '2026-11-09T12:00:00.000Z', seq: 1, prev: null, payload: { note: 'synthetic' } };

/** Honest envelope signed by the PRE-FIX code. Must verify byte-identically after fix (alpha files). */
const GOLDEN = {
  author: 'did:key:z6MkehRgf7yJbgaGfYsdoAsKdBPE3dj2CYhowQdcjqSJgvVd',
  cid: 'sha256-53bf37209a47642f6641d62090238bf6958e90b2d6d46667be31f2028678bb54',
  createdAt: '2026-11-09T12:00:00.000Z',
  ext: {},
  payload: { note: 'synthetic' },
  prev: null,
  seq: 1,
  sig: '_N5R72y3XgME4adOE7NLU6asiFDr9K7tGlMK1XfPXQw_RfSRXnuKwBDgxL9tEu_2cU_k6vchfxbhAdu_JOPkCw',
  type: 'classrup.test.divergence/v1',
  v: 1,
} as const;

const forged = (author: string, cid: string, sig: string) => ({
  v: 1, author, type: input.type, createdAt: input.createdAt, seq: 1, prev: null, payload: input.payload, ext: {}, cid, sig,
});
const SIG_IDENTITY_R_ZERO_S = 'AQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';

/** Each: engine accepts, strict rejects. name -> envelope. */
const FORGERIES: Record<string, ReturnType<typeof forged>> = {
  // A = identity point (small order). sig = R(identity)||S(0) verifies for ANY message: universal forgery for that DID.
  'small-order key A=identity, R=identity, S=0': forged(
    'did:key:z6MkeXATEjyXENzBXBxgC5EHk2JE5aqd7qMGGtDpLUH1e2Sj',
    'sha256-2a91e266d90dee24f094b3c03400261249bbae9b30f2d21b563609a192d06790',
    SIG_IDENTITY_R_ZERO_S,
  ),
  // A = 0x01..80 = identity (0,1) with negative x sign bit: non-canonical encoding.
  'non-canonical key A=identity with sign bit': forged(
    'did:key:z6MkeXATEjyXENzBXBxgC5EHk2JE5aqd7qMGGtDpLUH1e2Uw',
    'sha256-5e69d391b08908fd1dd332a30c22c48e35cfa00373b5acbc1b37f5bc2b352587',
    SIG_IDENTITY_R_ZERO_S,
  ),
  // A = 0xee..7f = y=p+1 aliasing y=1 (identity): non-canonical y >= p.
  'non-canonical key A=identity with y=p+1': forged(
    'did:key:z6MkvYDV6cfbwNp6jpaZGAcYpZgdfuK59wb3FKdA8t7sBVka',
    'sha256-23fe1d2408d082204f5001b5ea7c9dd3a811f6f6267e530725295d6cb020d906',
    SIG_IDENTITY_R_ZERO_S,
  ),
  // A = P + T8 (mixed order). R = rB + mT8 with (m+k)%8==0 cancels torsion under the cofactorless equation.
  'mixed-order key A=P+T8, torsion-cancelling R': forged(
    'did:key:z6MkrdrVLUn6GaiCDRxP9YJbPc4XvnXGvfYXo9bu4CVAupUo',
    'sha256-ed64e9a491ca85c9fc5e1adbdb73aa20f396ba66b943af958e0704131ba98364',
    '5v8OSVWSWyEA6M7rvU_-k-b9_HHCJrM0CaVw2RYlT3Kw-GQeyK5srwe5zM_aesJ1wvi_vapeh53na7QhzpUMAg',
  ),
  // Honest prime-order key, R = identity (small order), S = k*a mod L. Needs signer's scalar (own-key forgery).
  'small-order R=identity with prime-order key': forged(
    GOLDEN.author,
    GOLDEN.cid,
    'AQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA1vTuzw3TEYc8uURcC6aam8r1o3oXDr0FHlxJRt7aqCg',
  ),
};

/**
 * Honest prime-order key, R = rB + T8 (mixed order). Cofactored equation [8][S]B == [8]R + [8][k]A holds,
 * cofactorless does not: OpenSSL (Node 22) rejects, a cofactored/ZIP-215 engine would accept. No such engine
 * here => simulated below by forcing crypto.subtle.verify true. Strict noble verifier rejects regardless.
 */
const MIXED_ORDER_R = forged(
  GOLDEN.author,
  GOLDEN.cid,
  '6bL-mBWH765kePSLofpgzsYSbQ4m3ecqCiT2QNzXg-UOAxDaDz9xkx6xi2yDzg0TeZQmYTUj8cj5aeDWGg0DAQ',
);

/** Raw engine verify of the exact bytes verifyEnvelope signs over. Used as engine canary only. */
async function engineAccepts(env: Record<string, unknown>): Promise<boolean> {
  const { sig, ...unsigned } = env as { sig: string } & Record<string, unknown>;
  const key = await crypto.subtle.importKey('raw', publicKeyFromDid(env.author as string), 'Ed25519', false, ['verify']);
  return crypto.subtle.verify('Ed25519', key, decodeBase64url(sig, 64), enc.encode(strictCanonicalJson(unsigned)));
}
function strictAccepts(env: Record<string, unknown>): boolean {
  const { sig, ...unsigned } = env as { sig: string } & Record<string, unknown>;
  return ed25519VerifyStrict(decodeBase64url(sig, 64), enc.encode(strictCanonicalJson(unsigned)), publicKeyFromDid(env.author as string));
}

afterEach(() => vi.restoreAllMocks());

describe('legacy envelope: honest behaviour preserved (wire format, cid, errors)', () => {
  it('pre-fix golden envelope still verifies; cid stays sha256-<64 hex>', async () => {
    const v = await verifyEnvelope(GOLDEN, { now: NOW });
    expect(v.cid).toMatch(/^sha256-[0-9a-f]{64}$/);
    expect(v.cid).toBe(GOLDEN.cid);
    expect(Object.isFrozen(v)).toBe(true);
  });

  it('signEnvelope output is byte-identical to pre-fix golden (Ed25519 deterministic)', async () => {
    const signed = await signEnvelope(signer, input);
    expect(strictCanonicalJson(signed)).toBe(strictCanonicalJson(GOLDEN));
  });

  it('honest sign -> verify round-trip, expectedType/expectedAuthor honoured', async () => {
    const signed = await signEnvelope(signer, input);
    await expect(verifyEnvelope(signed, { now: NOW, expectedType: input.type, expectedAuthor: signer.principal })).resolves.toBeTruthy();
  });

  it('error messages unchanged: Invalid signature / CID mismatch / Invalid envelope fields', async () => {
    const badSig = { ...GOLDEN, sig: encodeBase64url(Uint8Array.from({ length: 64 }, (_, i) => (i === 0 ? 1 : 0))) };
    await expect(verifyEnvelope(badSig, { now: NOW })).rejects.toThrowError(INVALID_SIGNATURE);
    const badCid = { ...GOLDEN, payload: { note: 'tampered' } };
    await expect(verifyEnvelope(badCid, { now: NOW })).rejects.toThrow('CID mismatch');
    await expect(verifyEnvelope({ ...GOLDEN, extra: 1 }, { now: NOW })).rejects.toThrow('Invalid envelope fields');
    await expect(verifyEnvelope(null, { now: NOW })).rejects.toThrow();
  });

  it('DIV-09 errors carry a stable code beside the unchanged message', async () => {
    const badCid = { ...GOLDEN, payload: { note: 'tampered' } };
    await expect(verifyEnvelope(badCid, { now: NOW })).rejects.toMatchObject({ message: 'CID mismatch', code: 'FEDERATION_CID_MISMATCH' });
    await expect(verifyEnvelope({ ...GOLDEN, extra: 1 }, { now: NOW })).rejects.toMatchObject({
      message: 'Invalid envelope fields',
      code: 'FEDERATION_ENVELOPE_FIELDS_INVALID',
    });
    const raw = decodeBase64url(GOLDEN.sig, 64).slice();
    raw[40] = (raw[40] ?? 0) ^ 1;
    await expect(verifyEnvelope({ ...GOLDEN, sig: encodeBase64url(raw) }, { now: NOW })).rejects.toMatchObject({ code: 'FED_SIGNATURE_INVALID' });
  });

  it('flipped bit in honest sig rejected with Invalid signature', async () => {
    const raw = decodeBase64url(GOLDEN.sig, 64).slice();
    raw[40] = (raw[40] ?? 0) ^ 1;
    await expect(verifyEnvelope({ ...GOLDEN, sig: encodeBase64url(raw) }, { now: NOW })).rejects.toThrowError(INVALID_SIGNATURE);
  });

  it('malleable S+L rejected (already rejected by engine and strict)', async () => {
    const raw = decodeBase64url(GOLDEN.sig, 64).slice();
    let s = 0n;
    for (let i = 31; i >= 0; i--) s = (s << 8n) | BigInt(raw[32 + i] ?? 0);
    let t = s + ED25519_ORDER;
    for (let i = 0; i < 32; i++) { raw[32 + i] = Number(t & 0xffn); t >>= 8n; }
    await expect(verifyEnvelope({ ...GOLDEN, sig: encodeBase64url(raw) }, { now: NOW })).rejects.toThrowError(INVALID_SIGNATURE);
  });
});

describe('legacy envelope: strict Ed25519 policy (P1, cross-engine)', () => {
  it('vector sanity: strict verifier rejects every forgery', () => {
    for (const [name, env] of Object.entries(FORGERIES)) expect(strictAccepts(env), name).toBe(false);
  });

  for (const [name, env] of Object.entries(FORGERIES)) {
    it(`rejects forgery: ${name}`, async () => {
      await expect(verifyEnvelope(env, { now: NOW })).rejects.toThrowError(INVALID_SIGNATURE);
    });
  }

  it('engine independent: engine verify forced true, garbage sig still rejected', async () => {
    vi.spyOn(crypto.subtle, 'verify').mockResolvedValue(true);
    const raw = decodeBase64url(GOLDEN.sig, 64).slice();
    raw[3] = (raw[3] ?? 0) ^ 0x55;
    await expect(verifyEnvelope({ ...GOLDEN, sig: encodeBase64url(raw) }, { now: NOW })).rejects.toThrowError(INVALID_SIGNATURE);
  });

  it('mixed-order R: strict rejects, verifyEnvelope rejects (engine independent)', async () => {
    expect(strictAccepts(MIXED_ORDER_R)).toBe(false);
    await expect(verifyEnvelope(MIXED_ORDER_R, { now: NOW })).rejects.toThrowError(INVALID_SIGNATURE);
  });

  it('engine independent: mixed-order R rejected even when a cofactored engine would accept (verify forced true)', async () => {
    vi.spyOn(crypto.subtle, 'verify').mockResolvedValue(true);
    await expect(verifyEnvelope(MIXED_ORDER_R, { now: NOW })).rejects.toThrowError(INVALID_SIGNATURE);
  });

  it('engine independent: every forgery rejected even when engine verify forced true', async () => {
    vi.spyOn(crypto.subtle, 'verify').mockResolvedValue(true);
    for (const [name, env] of Object.entries(FORGERIES)) await expect(verifyEnvelope(env, { now: NOW }), name).rejects.toThrowError(INVALID_SIGNATURE);
  });

  it('honest verify still yields at the async engine signature check (callers race cancel/revoke there)', async () => {
    const spy = vi.spyOn(crypto.subtle, 'verify');
    await expect(verifyEnvelope(GOLDEN, { now: NOW })).resolves.toBeTruthy();
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('engine independent: engine without Ed25519 importKey (old WebKit) still verifies honest sig', async () => {
    // Fresh key, never verified in this file. ed25519VerifyStrictAsync caches imported keys per subtle, and signEnvelope
    // self-verifies, so the spy must be installed BEFORE signing: a cached key skips importKey and the test would pass
    // without ever touching the fallback it names.
    const freshSecret = Uint8Array.from({ length: 32 }, (_, i) => 200 + i);
    const freshSigner: StatementSigner = { principal: didFromPublicKey(ed25519GetPublicKey(freshSecret)), sign: async (bytes) => ed25519Sign(bytes, freshSecret), lock() {} };
    const real = crypto.subtle.importKey.bind(crypto.subtle) as (...a: unknown[]) => Promise<CryptoKey>;
    const importSpy = vi.spyOn(crypto.subtle, 'importKey').mockImplementation(((fmt: unknown, ...rest: unknown[]) => {
      if (rest[1] === 'Ed25519' || (rest[1] as { name?: string } | undefined)?.name === 'Ed25519') return Promise.reject(new DOMException('unsupported', 'NotSupportedError'));
      return real(fmt, ...rest);
    }) as typeof crypto.subtle.importKey);
    const honest = await signEnvelope(freshSigner, input);
    importSpy.mockClear();
    await expect(verifyEnvelope(honest, { now: NOW, expectedAuthor: freshSigner.principal })).resolves.toBeTruthy();
    expect(importSpy).toHaveBeenCalled();
  });
});

// Engine behaviour is pinned HERE and nowhere else (comms consent tests and tests/compat/protocol-divergence.test.ts do not assert it).
// These do not test our code: they document that the platform WebCrypto Ed25519 verify is non-strict and engine dependent,
// which is why verifyEnvelope must not trust it. Observed 2026-12-16, both on OpenSSL 3.5.9 (true = engine ACCEPTS the forgery):
//   Node 22.23.5: accepts every small-order / non-canonical / mixed-order-key forgery.
//   Node 24.22.3 (CI): rejects small-order and non-canonical keys and small-order R, but STILL accepts mixed-order key A=P+T8.
// A Node/OpenSSL upgrade can turn this block red with no regression in our code: then update the table or delete the block.
// Every rejection test above is engine independent and must stay.
const ENGINE_ACCEPTS: Readonly<Record<string, Readonly<Record<string, boolean>>>> = {
  '22': {
    'small-order key A=identity, R=identity, S=0': true,
    'non-canonical key A=identity with sign bit': true,
    'non-canonical key A=identity with y=p+1': true,
    'mixed-order key A=P+T8, torsion-cancelling R': true,
    'small-order R=identity with prime-order key': true,
    'mixed-order R=rB+T8 with prime-order key': false,
  },
  '24': {
    'small-order key A=identity, R=identity, S=0': false,
    'non-canonical key A=identity with sign bit': false,
    'non-canonical key A=identity with y=p+1': false,
    'mixed-order key A=P+T8, torsion-cancelling R': true,
    'small-order R=identity with prime-order key': false,
    'mixed-order R=rB+T8 with prime-order key': false,
  },
};
const nodeMajor = process.versions.node.split('.')[0] ?? '';
describe('ENGINE-CANARY (safe to delete when engine changes)', () => {
  it('table covers exactly the vectors of this file', () => {
    const names = [...Object.keys(FORGERIES), 'mixed-order R=rB+T8 with prime-order key'].sort();
    for (const [major, table] of Object.entries(ENGINE_ACCEPTS)) expect(Object.keys(table).sort(), `Node ${major}`).toEqual(names);
  });

  it.skipIf(!(nodeMajor in ENGINE_ACCEPTS))(`platform WebCrypto Ed25519 verdict per vector matches the observed table for Node ${nodeMajor} (only Node ${Object.keys(ENGINE_ACCEPTS).join('/')} are pinned)`, async () => {
    const expected = ENGINE_ACCEPTS[nodeMajor];
    const actual: Record<string, boolean> = {};
    for (const [name, env] of Object.entries(FORGERIES)) actual[name] = await engineAccepts(env);
    actual['mixed-order R=rB+T8 with prime-order key'] = await engineAccepts(MIXED_ORDER_R);
    expect(actual).toEqual(expected);
  });
});

describe('verified-signature memo cannot change a verdict (perf regression guard: re-verification of stored evidence)', () => {
  const flipFirst = (sig: string) => `${sig[0] === 'A' ? 'B' : 'A'}${sig.slice(1)}`;

  it('repeat verification of the same envelope keeps succeeding and stays frozen', async () => {
    for (let i = 0; i < 3; i++) expect(Object.isFrozen(await verifyEnvelope(GOLDEN, { now: NOW }))).toBe(true);
  });

  it('a memoised envelope does not vouch for a tampered signature with the same author and cid', async () => {
    await verifyEnvelope(GOLDEN, { now: NOW });
    await expect(verifyEnvelope({ ...GOLDEN, sig: flipFirst(GOLDEN.sig) }, { now: NOW })).rejects.toEqual(INVALID_SIGNATURE);
  });

  it('a memoised envelope does not vouch for changed content under the same cid and sig', async () => {
    await verifyEnvelope(GOLDEN, { now: NOW });
    await expect(verifyEnvelope({ ...GOLDEN, payload: { note: 'changed' } }, { now: NOW })).rejects.toEqual(new Error('CID mismatch'));
  });

  it('per-call policy still applies on a memo hit (type, author, validity window)', async () => {
    await verifyEnvelope(GOLDEN, { now: NOW });
    await expect(verifyEnvelope(GOLDEN, { now: NOW, expectedType: 'classrup.other/v1' })).rejects.toEqual(new Error('Wrong statement type'));
    await expect(verifyEnvelope(GOLDEN, { now: NOW, expectedAuthor: didFromPublicKey(ed25519GetPublicKey(Uint8Array.from({ length: 32 }, (_, i) => 99 - i))) })).rejects.toEqual(new Error('Unauthorized author'));
    await expect(verifyEnvelope(GOLDEN, { now: NOW + 10_000, maxAgeMs: 1 })).rejects.toEqual(new Error('Statement outside validity window'));
  });

  it('every pinned forgery is still rejected after the honest envelope for the same author is memoised', async () => {
    await verifyEnvelope(GOLDEN, { now: NOW });
    for (const [name, env] of Object.entries({ ...FORGERIES, mixed: MIXED_ORDER_R })) {
      await expect(verifyEnvelope(env, { now: NOW }), name).rejects.toEqual(INVALID_SIGNATURE);
    }
  });
});
