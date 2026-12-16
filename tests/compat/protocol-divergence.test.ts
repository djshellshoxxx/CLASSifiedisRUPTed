// Protocol divergence CHARACTERISATION tests. Ids are the requirement_id values of planning/compliance/compliance-matrix.json.
// Pin CURRENT behaviour of app-layer code vs protocol code. NOT a statement of desired behaviour.
// Each test fails loudly when behaviour changes => then protocol team decides, flip the assertion.
// Evidence only; synthetic data.
//
//   id      matrix title                          describe in this file                    docs/protocol request
//   DIV-01  Ed25519 verify policy                 DIV-01-ed25519-strictness (fixed: legacy path now strict)   IR-001
//   DIV-03  CID hex vs base64url                  DIV-03-cid-encoding                      IR-002
//   DIV-04  JCS implemented twice                 DIV-04-canonical-json                    IR-005
//   DIV-07  money minor-unit bounds               DIV-07-money-bound                       IR-003
//   DIV-09  error-code tables, signature codes    DIV-09-signature-error-codes             IR-004
// Matrix rows with NO test here yet: DIV-02 DIV-05 DIV-06 DIV-08 DIV-10 DIV-11 DIV-12.
// Platform-engine canary (WebCrypto accepts small-order forgeries) lives ONLY in packages/federation/src/envelope.test.ts.
//
// Imports: relative paths below ARE the package entrypoints (package.json "exports": "."). `@classrup/*` specifiers do not
// resolve from the repo root: root node_modules/@classrup links only discovery and i18n (verified: "Cannot find package
// '@classrup/kernel' imported from tests/compat"). Fixing that needs workspace deps in the root package.json + lockfile (not owned here).
import { describe, expect, it } from 'vitest';
import { canonicalJson, money as kernelMoney, sha256Hex, unwrap } from '../../packages/kernel/src/index.ts';
import {
  canonicalizeBytes,
  decodeBase64url,
  didFromPublicKey,
  ed25519GetPublicKey,
  ed25519Sign,
  encodeBase64url,
  jcs,
  sha256Base64url,
  sign as securitySign,
  verify as securityVerify,
  type KeyHandle,
  type KeyStatusInput,
  type StatementSigner,
} from '../../packages/security/src/index.ts';
import {
  cidOf,
  federationSignatureErrors,
  parseStrict,
  signEnvelope,
  signProtocolEnvelope,
  strictCanonicalJson,
  verifyEnvelope,
  verifyProtocolEnvelope,
} from '../../packages/federation/src/index.ts';
import { money as commerceMoney, parseMinor } from '../../packages/commerce/src/index.ts';

const NOW_ISO = '2026-11-09T12:00:00.000Z';
const NOW = Date.parse(NOW_ISO);
const secretKey = Uint8Array.from({ length: 32 }, (_, i) => i);
const publicKey = ed25519GetPublicKey(secretKey);
const did = didFromPublicKey(publicKey);
const legacySigner: StatementSigner = { principal: did, sign: async (b) => ed25519Sign(b, secretKey), lock() {} };
const body = { type: 'classrup.test.divergence/v1', createdAt: NOW_ISO, seq: 1, prev: null, payload: { note: 'synthetic' } };

const hexToBytes = (hex: string): Uint8Array => Uint8Array.from(hex.match(/../g) ?? [], (h) => Number.parseInt(h, 16));
const flipBit = (sigB64: string): string => {
  const raw = decodeBase64url(sigB64, 64).slice();
  raw[40] = (raw[40] ?? 0) ^ 1;
  return encodeBase64url(raw);
};

describe('DIV-01-ed25519-strictness: legacy envelope verify is strict since the P1 fix; same outcome as protocol path', () => {
  // Universal forgery: A = identity point (small order), R = identity, S = 0 verifies for every message on cofactorless engines.
  // That the platform WebCrypto ACCEPTS it is pinned ONLY in packages/federation/src/envelope.test.ts (ENGINE-CANARY block):
  // engine behaviour changes with Node/OpenSSL, so it is deliberately not asserted here. Everything below is engine independent.
  const identityKey = Uint8Array.from({ length: 32 }, (_, i) => (i === 0 ? 1 : 0));
  const identityDid = didFromPublicKey(identityKey);
  const sigBytes = Uint8Array.from({ length: 64 }, (_, i) => (i === 0 ? 1 : 0));

  // flip this when protocol team resolves IR-001 (strict Ed25519 policy pinned in CTR)
  it('DIV-01-ed25519-strictness identity-key forgery is rejected by legacy verifyEnvelope and by protocol verify, with each path\'s own error', async () => {
    const unsignedBody = { v: 1, author: identityDid, type: body.type, createdAt: NOW_ISO, seq: 1, prev: null, payload: body.payload, ext: {} };
    const cid = `sha256-${await sha256Hex(strictCanonicalJson(unsignedBody))}`;
    const forged = { ...unsignedBody, cid, sig: encodeBase64url(sigBytes) };

    // Legacy path: strict since P1 fix. Exact pin: 'Invalid signature encoding' etc. must not satisfy this.
    await expect(verifyEnvelope(forged, { now: NOW })).rejects.toThrowError(new Error('Invalid signature'));

    // Protocol path: same forgery, protocol cid, rejected too.
    const protoBody = { v: 1, ...body, author: identityDid, ext: {} };
    const protoCid = unwrap(cidOf(protoBody));
    const protoRes = verifyProtocolEnvelope(unwrap(parseStrict(JSON.stringify({ ...protoBody, cid: protoCid, sig: encodeBase64url(sigBytes) }))));
    expect(protoRes.ok).toBe(false);
    if (!protoRes.ok) expect(protoRes.error.code).toBe('FED_SIGNATURE_INVALID');
  });
});

describe('DIV-03-cid-encoding: legacy hex cid vs protocol base64url cid', () => {
  // flip this when protocol team resolves IR-002 (one CID encoding for all envelopes)
  it('DIV-03-cid-encoding legacy cid is sha256-<64 hex>, protocol cidOf is sha256-<43 base64url>, same digest', async () => {
    const legacy = await signEnvelope(legacySigner, body);
    const protocolCid = unwrap(cidOf({ ...legacy }));
    expect(legacy.cid).toMatch(/^sha256-[0-9a-f]{64}$/);
    expect(protocolCid).toMatch(/^sha256-[A-Za-z0-9_-]{43}$/);
    expect(protocolCid).not.toBe(legacy.cid);
    // Same JCS bytes, same SHA-256. Only the text encoding differs.
    expect(`sha256-${encodeBase64url(hexToBytes(legacy.cid.slice('sha256-'.length)))}`).toBe(protocolCid);
  });

  // flip this when protocol team resolves IR-002
  it('DIV-03-cid-encoding legacy-signed envelope is rejected by protocol verify with FEDERATION_CID_MISMATCH', async () => {
    const legacy = await signEnvelope(legacySigner, body);
    const parsed = unwrap(parseStrict(JSON.stringify(legacy)));
    const res = verifyProtocolEnvelope(parsed);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.code).toBe('FEDERATION_CID_MISMATCH');
  });

  // flip this when protocol team resolves IR-002
  it('DIV-03-cid-encoding protocol-signed envelope is rejected by legacy verifyEnvelope (Invalid envelope identity)', async () => {
    const draft = { v: 1, ...body, author: did, ext: {} };
    const protocol = unwrap(signProtocolEnvelope(draft, secretKey));
    expect(protocol.cid).toMatch(/^sha256-[A-Za-z0-9_-]{43}$/);
    await expect(verifyEnvelope(protocol, { now: NOW })).rejects.toThrow('Invalid envelope identity');
  });
});

describe('DIV-04-canonical-json: kernel canonicalJson vs security jcs/canonicalizeBytes', () => {
  const lone = '\ud800';
  const classWithToJson = new (class Tagged { toJSON(): string { return 'x'; } })();
  const nullProto = Object.assign(Object.create(null) as Record<string, number>, { b: 1, a: 2 });

  // flip this when protocol team resolves IR-005 (one canonicalizer, one JSON domain)
  it('DIV-04-canonical-json agree on in-domain JSON: key order, floats, -0, astral key order, null-proto objects', () => {
    for (const v of [{ b: 1, a: [1.5, 1e21, -0, 'x'] }, { '😀': 1, '￿': 2 }, nullProto, [], {}, 'é', null, true, 0]) {
      expect(canonicalJson(v)).toBe(jcs(v));
      expect(new TextDecoder().decode(canonicalizeBytes(v))).toBe(canonicalJson(v));
    }
  });

  // flip this when protocol team resolves IR-005
  it('DIV-04-canonical-json undefined member: kernel drops it, security throws', () => {
    expect(canonicalJson({ a: 1, b: undefined })).toBe('{"a":1}');
    expect(() => jcs({ a: 1, b: undefined })).toThrow();
    expect(() => canonicalizeBytes({ a: 1, b: undefined })).toThrow();
    // Same for undefined in arrays (kernel -> null), function/symbol members, top-level undefined (kernel -> 'null').
    expect(canonicalJson([1, undefined])).toBe('[1,null]');
    expect(() => jcs([1, undefined])).toThrow();
    expect(canonicalJson({ a: 1, f() {}, s: Symbol('x') })).toBe('{"a":1}');
    expect(() => jcs({ a: 1, f() {} })).toThrow();
    expect(canonicalJson(undefined)).toBe('null');
    expect(() => jcs(undefined)).toThrow();
  });

  // flip this when protocol team resolves IR-005
  it('DIV-04-canonical-json toJSON: kernel honours it (own member, Date, class), security throws', () => {
    expect(canonicalJson({ a: 1, toJSON: () => ({ z: 9 }) })).toBe('{"z":9}');
    expect(() => jcs({ a: 1, toJSON: () => ({ z: 9 }) })).toThrow();
    expect(canonicalJson(new Date(0))).toBe('"1970-01-01T00:00:00.000Z"');
    expect(() => jcs(new Date(0))).toThrow();
    expect(canonicalJson(classWithToJson)).toBe('"x"');
    expect(() => jcs(classWithToJson)).toThrow();
    // Non-plain objects too: Map serialises as {} in kernel.
    expect(canonicalJson(new Map([['k', 1]]))).toBe('{}');
    expect(() => jcs(new Map([['k', 1]]))).toThrow();
  });

  // flip this when protocol team resolves IR-005
  it('DIV-04-canonical-json bigint: both throw, kernel with TypeError and message, security with generic error', () => {
    expect(() => canonicalJson({ a: 1n })).toThrow(TypeError);
    expect(() => canonicalJson({ a: 1n })).toThrow('bigint must be encoded as a string');
    expect(() => jcs({ a: 1n })).toThrow();
    expect(() => canonicalizeBytes({ a: 1n })).toThrow();
  });

  // flip this when protocol team resolves IR-005
  it('DIV-04-canonical-json lone surrogate: kernel emits ASCII-escaped \\ud800 text (value and key), security throws', () => {
    expect(canonicalJson({ a: lone })).toBe('{"a":"\\ud800"}');
    expect(canonicalJson({ [lone]: 1 })).toBe('{"\\ud800":1}');
    expect(() => jcs({ a: lone })).toThrow();
    expect(() => jcs({ [lone]: 1 })).toThrow();
    // Legacy federation strictCanonicalJson wraps kernel but adds its own lone-surrogate check: matches security here.
    expect(() => strictCanonicalJson({ a: lone })).toThrow('Invalid Unicode');
  });

  // flip this when protocol team resolves IR-005
  it('DIV-04-canonical-json non-finite: both throw (agree), kernel TypeError', () => {
    expect(() => canonicalJson({ a: Number.NaN })).toThrow(TypeError);
    expect(() => jcs({ a: Number.NaN })).toThrow();
    expect(() => canonicalJson({ a: Number.POSITIVE_INFINITY })).toThrow(TypeError);
    expect(() => jcs({ a: Number.POSITIVE_INFINITY })).toThrow();
  });
});

describe('DIV-07-money-bound: kernel money() 78 digits vs commerce 10^38-1', () => {
  const digits78 = '1' + '0'.repeat(77);
  const maxCommerce = '9'.repeat(38);
  const overCommerce = '1' + '0'.repeat(38);

  // flip this when protocol team resolves IR-003 (one money magnitude bound)
  it('DIV-07-money-bound kernel schema accepts 78-digit amount that commerce rejects with COMMERCE_MONEY_OVERFLOW', () => {
    expect(kernelMoney().safeParse({ amount: digits78, currency: 'USD' }).success).toBe(true);
    expect(kernelMoney().safeParse({ amount: '9'.repeat(78), currency: 'USD' }).success).toBe(true);
    for (const rejected of [parseMinor(digits78), commerceMoney(digits78, 'USD')]) {
      expect(rejected.ok).toBe(false);
      if (!rejected.ok) expect(rejected.error.code).toBe('COMMERCE_MONEY_OVERFLOW');
    }
  });

  // flip this when protocol team resolves IR-003
  it('DIV-07-money-bound boundary: kernel accepts 10^38, commerce accepts only up to 10^38-1; kernel stops at 78 digits', () => {
    expect(kernelMoney().safeParse({ amount: maxCommerce, currency: 'USD' }).success).toBe(true);
    expect(kernelMoney().safeParse({ amount: overCommerce, currency: 'USD' }).success).toBe(true);
    expect(kernelMoney().safeParse({ amount: '9'.repeat(79), currency: 'USD' }).success).toBe(false);
    expect(parseMinor(maxCommerce).ok).toBe(true);
    const over = parseMinor(overCommerce);
    expect(over.ok).toBe(false);
    if (!over.ok) expect(over.error.code).toBe('COMMERCE_MONEY_OVERFLOW');
    // Negative side symmetric.
    expect(kernelMoney().safeParse({ amount: `-${overCommerce}`, currency: 'USD' }).success).toBe(true);
    expect(parseMinor(`-${overCommerce}`).ok).toBe(false);
  });
});

describe('DIV-09-signature-error-codes: FED_SIGNATURE_INVALID vs SECURITY_SIGNATURE_INVALID', () => {
  const kid = sha256Base64url(publicKey);
  const handle: KeyHandle = { kid, role: 'device', publicKey, sign: (bytes) => ed25519Sign(bytes, secretKey) };
  const status: KeyStatusInput = {
    status: 'active', keyId: kid, publicKey, freshnessClass: 'fresh', freshnessCheckedAt: NOW_ISO, freshnessIssuedAt: NOW_ISO,
  };
  const consent = {
    subjectType: 'mutiny_cycle',
    subjectRef: '0192f430-0000-7000-8000-000000000001',
    subjectRevision: 4,
    subjectRevisionHash: 'sha256-n4bQgYhMfWWaL-qgxVrQFaO_TxsrC4Is0V1sFbDwCgg',
    statementKey: 'consent.mutiny.cycle.commit.v1',
  };

  // flip this when protocol team resolves IR-004 (one code for one Ed25519 failure, or documented mapping)
  it('DIV-09-signature-error-codes same key, one flipped sig bit: federation says FED_SIGNATURE_INVALID/400, security says SECURITY_SIGNATURE_INVALID/422', async () => {
    // federation protocol envelope
    const protocol = unwrap(signProtocolEnvelope({ v: 1, ...body, author: did, ext: {} }, secretKey));
    expect(verifyProtocolEnvelope(unwrap(parseStrict(JSON.stringify(protocol)))).ok).toBe(true);
    const fedBad = verifyProtocolEnvelope(unwrap(parseStrict(JSON.stringify({ ...protocol, sig: flipBit(protocol.sig) }))));
    expect(fedBad.ok).toBe(false);

    // security envelope
    const signed = unwrap(await securitySign('classrup/consent/v1', consent, handle, { inline: true, signedAt: NOW_ISO }));
    const expectations = { expectedContext: 'classrup/consent/v1' };
    expect((await securityVerify(signed, expectations, status, undefined, { now: NOW })).accepted).toBe(true);
    const secBad = await securityVerify({ ...signed, sig: flipBit(signed.sig) }, expectations, status, undefined, { now: NOW });
    expect(secBad.accepted).toBe(false);

    if (fedBad.ok) throw new Error('unreachable');
    expect(fedBad.error.code).toBe('FED_SIGNATURE_INVALID');
    expect(fedBad.error.status).toBe(400);
    expect(secBad.reason).toBe('SECURITY_SIGNATURE_INVALID');
    expect(secBad.error?.code).toBe('SECURITY_SIGNATURE_INVALID');
    expect(secBad.error?.status).toBe(422);
    expect(fedBad.error.code).not.toBe(secBad.error?.code);
    expect(federationSignatureErrors.has('FED_SIGNATURE_INVALID')).toBe(true);
  });
});
