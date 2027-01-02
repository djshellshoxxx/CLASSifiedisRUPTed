import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';
import { createLogger, createMetricsRegistry, createRingBufferSink, createSystemClock, unwrap } from '@classrup/kernel';
import {
  decodeBase64url,
  didFromPublicKey,
  ed25519GetPublicKey,
  ed25519Sign,
  ed25519VerifyStrict,
  ed25519VerifyStrictAsync,
  encodeBase64url,
  jcs,
  sha256,
  sha256Base64url,
} from '../index.ts';
import {
  ENVELOPE_FORMAT,
  MAX_PAYLOAD_BYTES,
  SIGNATURE_HONESTY_NOTES,
  findPrefixConflicts,
  inventory,
  payloadHashOf,
  securitySignatureErrors,
  sign,
  verify,
  type InventoryEntry,
  type KeyHandle,
  type KeyRole,
  type KeyStatusInput,
  type SecurityEnvelope,
} from './index.ts';

const ROOT = join(import.meta.dirname, '..', '..', '..', '..', '..');
const SIGNATURES_DIR = import.meta.dirname;

const rfc8785 = JSON.parse(readFileSync(join(ROOT, 'tests/fixtures/federation/rfc8785.json'), 'utf8')) as {
  vectors: { name: string; inputJson: string; expectedCanonical: string }[];
};
const rfc8032 = JSON.parse(readFileSync(join(ROOT, 'tests/fixtures/federation/rfc8032.json'), 'utf8')) as {
  vectors: { name: string; secretKey: string; publicKey: string; messageHex: string; signature: string }[];
  malleableVectors: { name: string; publicKey: string; messageHex: string; signature: string }[];
  smallOrderPublicKeys: string[];
};
const golden = JSON.parse(readFileSync(join(ROOT, 'tests/fixtures/federation/envelope-golden.json'), 'utf8')) as {
  clock: string;
  keys: {
    root: { seedHex: string; publicKeyBase64url: string; did: string };
    device: { seedHex: string; publicKeyBase64url: string; did: string; kid: string };
    relay: { seedHex: string; publicKeyBase64url: string; did: string };
  };
  securityEnvelopes: {
    consentHashOnly: { envelope: SecurityEnvelope; payload: Record<string, unknown>; headerCanonical: string };
    consentInline: { envelope: SecurityEnvelope; payload: Record<string, unknown>; headerCanonical: string };
    receiptWithKeyLink: { envelope: SecurityEnvelope; payload: Record<string, unknown>; headerCanonical: string; keyLinkBytes: number; payloadBytes: number };
  };
};

const hexToBytes = (hex: string): Uint8Array => {
  if (hex.length === 0) return new Uint8Array(0);
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
};

const FIXED_NOW_ISO = '2026-11-04T10:00:00.000Z';
const FIXED_NOW_MS = Date.parse(FIXED_NOW_ISO);

function makeHandle(seedHex: string, role: KeyRole = 'device'): { handle: KeyHandle; pub: Uint8Array; kid: string } {
  const sk = hexToBytes(seedHex);
  const pub = ed25519GetPublicKey(sk);
  const kid = sha256Base64url(pub);
  return {
    pub,
    kid,
    handle: {
      kid,
      role,
      publicKey: pub,
      sign: (bytes: Uint8Array) => ed25519Sign(bytes, sk),
    },
  };
}

function activeStatus(pub: Uint8Array, kid: string, freshnessClass: 'fresh' | 'stale' | 'unknown' = 'fresh'): KeyStatusInput {
  return {
    status: 'active',
    keyId: kid,
    publicKey: pub,
    freshnessClass,
    freshnessCheckedAt: FIXED_NOW_ISO,
    freshnessIssuedAt: FIXED_NOW_ISO,
  };
}

const consentPayload = (rev = 4) => ({
  subjectType: 'mutiny_cycle',
  subjectRef: '0192f430-0000-7000-8000-000000000001',
  subjectRevision: rev,
  subjectRevisionHash: 'sha256-n4bQgYhMfWWaL-qgxVrQFaO_TxsrC4Is0V1sFbDwCgg',
  statementKey: 'consent.mutiny.cycle.commit.v1',
});

const receiptPayload = () => ({
  claimCid: 'sha256-n4bQgYhMfWWaL-qgxVrQFaO_TxsrC4Is0V1sFbDwCgg',
  dealId: '0192f430-0000-7000-8000-000000000002',
  contextCid: 'sha256-OnvT4jYKPSnupDb8-35ExzXRF8QtHBg1QgtrmULdTxs',
  amount: { amount: '4500', currency: 'EUR' },
  method: 'cash',
});

describe('F16.S02.M03 Domain-Separated Signature Envelopes & Prefix Inventory (PS-130)', () => {
  it('TEST-PS-130-09.T01 signs a consent payload inline and verifies with expected context and binding', async () => {
    const { handle, pub, kid } = makeHandle(golden.keys.device.seedHex, 'device');
    const payload = consentPayload(4);
    const signed = unwrap(await sign('classrup/consent/v1', payload, handle, { inline: true, signedAt: FIXED_NOW_ISO }));

    expect(ENVELOPE_FORMAT).toBe('classrup.security.envelope/v1');
    expect(signed.v).toBe(1);
    expect(signed.ctx).toBe('classrup/consent/v1');
    expect(signed.kid).toBe(kid);
    expect(signed.alg).toBe('ed25519');
    expect(signed.signedAt).toBe(FIXED_NOW_ISO);
    const expectedHash = unwrap(payloadHashOf(payload));
    expect(expectedHash).toBe(`sha256-${sha256Base64url(new TextEncoder().encode(jcs(payload)))}`);
    expect(signed.payloadHash).toBe(expectedHash);
    expect(signed.payload).toEqual(payload);
    expect(decodeBase64url(signed.sig, 64).length).toBe(64);

    // Header signed bytes match JCS({ v, ctx, kid, alg, signedAt, payloadHash })
    const headerBytes = new TextEncoder().encode(
      jcs({ v: 1, ctx: 'classrup/consent/v1', kid, alg: 'ed25519', signedAt: FIXED_NOW_ISO, payloadHash: expectedHash }),
    );
    expect(new TextDecoder().decode(headerBytes).startsWith('{"alg":"ed25519","ctx":"classrup/consent/v1"')).toBe(true);
    expect(encodeBase64url(ed25519Sign(headerBytes, hexToBytes(golden.keys.device.seedHex)))).toBe(signed.sig);

    const res = await verify(
      signed,
      { expectedContext: 'classrup/consent/v1', expectedBinding: payload },
      activeStatus(pub, kid),
      undefined,
      { now: FIXED_NOW_MS },
    );
    expect(res).toEqual({
      accepted: true,
      signatureValid: true,
      contextOk: true,
      bindingOk: true,
      payloadHashOk: true,
      keyStatus: 'active',
      freshnessClass: 'fresh',
      flags: [],
    });
  });

  it('TEST-PS-130-09.T02 enforces strict RFC 8032 verification and rejects malleable S and small-order keys with SECURITY_SIGNATURE_INVALID', async () => {
    // 1. All RFC 8032 section 7.1 vectors and malleable vectors pass/fail through the shared primitive
    for (const v of rfc8032.vectors) {
      const sk = hexToBytes(v.secretKey);
      const pk = hexToBytes(v.publicKey);
      const msg = hexToBytes(v.messageHex);
      const sig = ed25519Sign(msg, sk);
      expect(sig).toEqual(hexToBytes(v.signature));
      expect(ed25519VerifyStrict(sig, msg, pk)).toBe(true);
      expect(await ed25519VerifyStrictAsync(sig, msg, pk)).toBe(true);
    }
    for (const mv of rfc8032.malleableVectors) {
      const sig = hexToBytes(mv.signature);
      const msg = hexToBytes(mv.messageHex);
      const pk = hexToBytes(mv.publicKey);
      expect(ed25519VerifyStrict(sig, msg, pk)).toBe(false);
      expect(await ed25519VerifyStrictAsync(sig, msg, pk)).toBe(false);
    }

    // 2. Replace S with S + L on signed security envelope header
    const { handle, pub, kid } = makeHandle(golden.keys.device.seedHex, 'device');
    const payload = consentPayload(4);
    const signed = unwrap(await sign('classrup/consent/v1', payload, handle, { inline: true, signedAt: FIXED_NOW_ISO }));

    const L = 2n ** 252n + 27742317777372353535851937790883648493n;
    const rawSig = decodeBase64url(signed.sig, 64);
    let sVal = 0n;
    for (let i = 31; i >= 0; i--) sVal = (sVal << 8n) | BigInt(rawSig[32 + i] ?? 0);
    const nonCanon = sVal + L < 1n << 256n ? sVal + L : L;
    const malSig = rawSig.slice();
    let t = nonCanon;
    for (let i = 0; i < 32; i++) {
      malSig[32 + i] = Number(t & 0xffn);
      t >>= 8n;
    }
    const malleableEnv = { ...signed, sig: encodeBase64url(malSig) };
    const malRes = await verify(
      malleableEnv,
      { expectedContext: 'classrup/consent/v1' },
      activeStatus(pub, kid),
      undefined,
      { now: FIXED_NOW_MS },
    );
    expect(malRes.accepted).toBe(false);
    expect(malRes.reason).toBe('SECURITY_SIGNATURE_INVALID');

    // 3. Small-order public keys must be rejected even with forged (R=(0,1), S=0) matching header & kid
    const zeroOrderSigBytes = new Uint8Array(64);
    zeroOrderSigBytes[0] = 1; // R = (0, 1), S = 0 satisfies [8][S]B == [8]R + [8][k]A for all 8-torsion A
    const zeroOrderSig = encodeBase64url(zeroOrderSigBytes);
    for (const smallHex of rfc8032.smallOrderPublicKeys) {
      const smallPub = hexToBytes(smallHex);
      const smallKid = sha256Base64url(smallPub);
      const smallEnv = { ...signed, kid: smallKid, sig: zeroOrderSig };
      const smallRes = await verify(
        smallEnv,
        { expectedContext: 'classrup/consent/v1' },
        activeStatus(smallPub, smallKid),
        undefined,
        { now: FIXED_NOW_MS },
      );
      expect(smallRes.accepted).toBe(false);
      expect(smallRes.reason).toBe('SECURITY_SIGNATURE_INVALID');
    }
  });

  it('TEST-PS-130-09.T03 proves cross-context separation and header mutation sensitivity via property tests', async () => {
    const { handle: devHandle, pub: devPub, kid: devKid } = makeHandle(golden.keys.device.seedHex, 'device');

    await fc.assert(
      fc.asyncProperty(
        fc.uuid(),
        fc.integer({ min: 1, max: 10000 }),
        fc.stringMatching(/^[a-z0-9.]{5,30}$/),
        fc.constantFrom('v', 'kid', 'alg', 'signedAt', 'payloadHash') as fc.Arbitrary<'v' | 'kid' | 'alg' | 'signedAt' | 'payloadHash'>,
        async (ref, rev, stmtKey, mutatedField) => {
          const payload = {
            subjectType: 'mutiny_cycle',
            subjectRef: ref,
            subjectRevision: rev,
            subjectRevisionHash: `sha256-${sha256Base64url(new TextEncoder().encode(ref + rev))}`,
            statementKey: stmtKey,
          };
          const env = unwrap(await sign('classrup/consent/v1', payload, devHandle, { inline: true, signedAt: FIXED_NOW_ISO }));

          // Cross-context verification always fails with SECURITY_CONTEXT_MISMATCH
          const wrongCtx = await verify(
            env,
            { expectedContext: 'classrup/receipt/v1' },
            activeStatus(devPub, devKid),
            undefined,
            { now: FIXED_NOW_MS },
          );
          expect(wrongCtx.accepted).toBe(false);
          expect(wrongCtx.reason).toBe('SECURITY_CONTEXT_MISMATCH');

          // Single header mutation always fails
          const mutated: Record<string, unknown> = { ...env };
          if (mutatedField === 'v') mutated['v'] = 2;
          if (mutatedField === 'kid') mutated['kid'] = 'AAAA' + devKid.slice(4);
          if (mutatedField === 'alg') mutated['alg'] = 'es256';
          if (mutatedField === 'signedAt') mutated['signedAt'] = '2026-11-04T10:00:01.000Z';
          if (mutatedField === 'payloadHash') {
            const ph = env.payloadHash;
            mutated['payloadHash'] = ph.slice(0, -1) + (ph.endsWith('A') ? 'B' : 'A');
          }
          const mutRes = await verify(
            mutated,
            { expectedContext: 'classrup/consent/v1' },
            activeStatus(devPub, devKid),
            undefined,
            { now: FIXED_NOW_MS },
          );
          expect(mutRes.accepted).toBe(false);
        },
      ),
      { numRuns: 200, seed: 20261211 },
    );
  });

  it('TEST-PS-130-09.T04 rejects floats, duplicate keys, unsorted keys, lone surrogates, >64 KiB, v 2, alg es256, and verifies RFC 8785 vectors', async () => {
    const { handle, pub, kid } = makeHandle(golden.keys.device.seedHex, 'device');
    const payload = consentPayload(4);
    const valid = unwrap(await sign('classrup/consent/v1', payload, handle, { inline: false, signedAt: FIXED_NOW_ISO }));

    // Float in payload
    const floatRes = await verify(valid, { expectedContext: 'classrup/consent/v1' }, activeStatus(pub, kid), { ...payload, extra: 1.5 }, { now: FIXED_NOW_MS });
    expect(floatRes.accepted).toBe(false);
    expect(floatRes.reason).toBe('SECURITY_PAYLOAD_NOT_CANONICAL');

    // Duplicate keys in raw payload JSON string
    const dupJson = `{"subjectType":"mutiny_cycle","subjectType":"mutiny_cycle","subjectRef":"1","subjectRevision":4,"subjectRevisionHash":"h","statementKey":"k"}`;
    const dupRes = await verify(valid, { expectedContext: 'classrup/consent/v1' }, activeStatus(pub, kid), dupJson, { now: FIXED_NOW_MS });
    expect(dupRes.accepted).toBe(false);
    expect(dupRes.reason).toBe('SECURITY_PAYLOAD_NOT_CANONICAL');

    // Unsorted keys in transmitted JSON payload / inline envelope payload
    const unsortedJson = JSON.stringify({ z: 1, a: 2 });
    const unsortedRes = await verify(valid, { expectedContext: 'classrup/consent/v1' }, activeStatus(pub, kid), unsortedJson, { now: FIXED_NOW_MS });
    expect(unsortedRes.accepted).toBe(false);
    expect(unsortedRes.reason).toBe('SECURITY_PAYLOAD_NOT_CANONICAL');

    const inlineValid = unwrap(await sign('classrup/consent/v1', payload, handle, { inline: true, signedAt: FIXED_NOW_ISO }));
    const unsortedInline = { ...inlineValid, payload: { subjectType: 'mutiny_cycle', a: 1 } };
    const unsortedInlineRes = await verify(unsortedInline, { expectedContext: 'classrup/consent/v1' }, activeStatus(pub, kid), undefined, { now: FIXED_NOW_MS });
    expect(unsortedInlineRes.accepted).toBe(false);
    expect(unsortedInlineRes.reason).toBe('SECURITY_PAYLOAD_NOT_CANONICAL');

    // Lone surrogate in payload
    const loneRes = await verify(valid, { expectedContext: 'classrup/consent/v1' }, activeStatus(pub, kid), { ...payload, note: '\ud800' }, { now: FIXED_NOW_MS });
    expect(loneRes.accepted).toBe(false);
    expect(loneRes.reason).toBe('SECURITY_PAYLOAD_NOT_CANONICAL');

    // 65 KiB payload (> 65536 bytes)
    expect(MAX_PAYLOAD_BYTES).toBe(65536);
    const bigPayload = { ...payload, pad: 'x'.repeat(65 * 1024) };
    const bigSign = await sign('classrup/consent/v1', bigPayload, handle, { inline: false });
    expect(bigSign.ok).toBe(false);
    if (!bigSign.ok) expect(bigSign.error.code).toBe('PAYLOAD_TOO_LARGE');

    const bigVerify = await verify(valid, { expectedContext: 'classrup/consent/v1' }, activeStatus(pub, kid), bigPayload, { now: FIXED_NOW_MS });
    expect(bigVerify.accepted).toBe(false);
    expect(bigVerify.reason).toBe('PAYLOAD_TOO_LARGE');

    // v: 2
    const v2Res = await verify({ ...inlineValid, v: 2 }, { expectedContext: 'classrup/consent/v1' }, activeStatus(pub, kid), undefined, { now: FIXED_NOW_MS });
    expect(v2Res.accepted).toBe(false);
    expect(v2Res.reason).toBe('UNSUPPORTED_SCHEMA_VERSION');

    // alg: 'es256'
    const algRes = await verify({ ...inlineValid, alg: 'es256' }, { expectedContext: 'classrup/consent/v1' }, activeStatus(pub, kid), undefined, { now: FIXED_NOW_MS });
    expect(algRes.accepted).toBe(false);
    expect(algRes.reason).toBe('SECURITY_SIGNATURE_INVALID');

    // RFC 8785 vectors match canonical forms
    for (const v of rfc8785.vectors) {
      expect(jcs(JSON.parse(v.inputJson))).toBe(v.expectedCanonical);
    }
  });

  it('TEST-PS-130-09.T05 rejects revision, subjectRef, and statementKey mismatches with SECURITY_BINDING_MISMATCH while signatureValid is true', async () => {
    const { handle, pub, kid } = makeHandle(golden.keys.device.seedHex, 'device');
    const payload = consentPayload(4);
    const signed = unwrap(await sign('classrup/consent/v1', payload, handle, { inline: true, signedAt: FIXED_NOW_ISO }));

    for (const badBinding of [
      { ...payload, subjectRevision: 5 },
      { ...payload, subjectRef: '0192f430-0000-7000-8000-999999999999' },
      { ...payload, statementKey: 'consent.bazaar.offer.accept.v1' },
    ]) {
      const res = await verify(
        signed,
        { expectedContext: 'classrup/consent/v1', expectedBinding: badBinding },
        activeStatus(pub, kid),
        undefined,
        { now: FIXED_NOW_MS },
      );
      expect(res.accepted).toBe(false);
      expect(res.reason).toBe('SECURITY_BINDING_MISMATCH');
      expect(res.signatureValid).toBe(true);
      expect(res.bindingOk).toBe(false);
      expect(res.payloadHashOk).toBe(true);
    }
  });

  it('TEST-PS-130-09.T06 handles active, revoked, unknown freshness, unknown signer, and backdated signedAt clockClaim', async () => {
    const { handle, pub, kid } = makeHandle(golden.keys.device.seedHex, 'device');
    const payload = consentPayload(4);
    const signed = unwrap(await sign('classrup/consent/v1', payload, handle, { inline: true, signedAt: FIXED_NOW_ISO }));

    // active-fresh
    const okRes = await verify(signed, { expectedContext: 'classrup/consent/v1', expectedBinding: payload }, activeStatus(pub, kid, 'fresh'), undefined, { now: FIXED_NOW_MS });
    expect(okRes.accepted).toBe(true);
    expect(okRes.freshnessClass).toBe('fresh');

    // revoked before first sight
    const revRes = await verify(signed, { expectedContext: 'classrup/consent/v1', expectedBinding: payload }, { ...activeStatus(pub, kid), status: 'revoked' }, undefined, { now: FIXED_NOW_MS });
    expect(revRes.accepted).toBe(false);
    expect(revRes.reason).toBe('SECURITY_KEY_REVOKED');

    // active with freshness unknown after 9 days (never upgraded)
    const unkFreshRes = await verify(signed, { expectedContext: 'classrup/consent/v1', expectedBinding: payload }, activeStatus(pub, kid, 'unknown'), undefined, { now: FIXED_NOW_MS });
    expect(unkFreshRes.accepted).toBe(true);
    expect(unkFreshRes.freshnessClass).toBe('unknown');

    // unknown signer key
    const unkSignerRes = await verify(signed, { expectedContext: 'classrup/consent/v1', expectedBinding: payload }, { status: 'unknown', publicKey: pub, freshnessClass: 'unknown' }, undefined, { now: FIXED_NOW_MS });
    expect(unkSignerRes.accepted).toBe(false);
    expect(unkSignerRes.reason).toBe('SECURITY_SIGNER_UNKNOWN');
    expect(unkSignerRes.keyStatus).toBe('unknown');

    // backdated signedAt (40 days ago) and future signedAt (3 days ahead): flagged clockClaim without changing key status
    const pastSignedAt = new Date(FIXED_NOW_MS - 40 * 86_400_000).toISOString();
    const backdated = unwrap(await sign('classrup/consent/v1', payload, handle, { inline: true, signedAt: pastSignedAt }));
    const backRes = await verify(backdated, { expectedContext: 'classrup/consent/v1', expectedBinding: payload }, activeStatus(pub, kid, 'fresh'), undefined, { now: FIXED_NOW_MS });
    expect(backRes.accepted).toBe(true);
    expect(backRes.keyStatus).toBe('active');
    expect(backRes.flags).toContain('clockClaim');

    const futureSignedAt = new Date(FIXED_NOW_MS + 3 * 86_400_000).toISOString();
    const futured = unwrap(await sign('classrup/consent/v1', payload, handle, { inline: true, signedAt: futureSignedAt }));
    const futRes = await verify(futured, { expectedContext: 'classrup/consent/v1', expectedBinding: payload }, activeStatus(pub, kid, 'fresh'), undefined, { now: FIXED_NOW_MS });
    expect(futRes.accepted).toBe(true);
    expect(futRes.flags).toContain('clockClaim');
  });

  it('TEST-PS-130-09.T07 contains no signJcs/verifyJcs/local crypto implementations, rejects unknown contexts and raw key bytes', async () => {
    const files = readdirSync(SIGNATURES_DIR).filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts'));
    for (const f of files) {
      const src = readFileSync(join(SIGNATURES_DIR, f), 'utf8');
      expect(src).not.toMatch(/\bsignJcs\b|\bverifyJcs\b/);
      expect(src).not.toMatch(/@noble\/|from\s+['"]canonicalize['"]|\.\.\/primitives/);
      expect(src).not.toMatch(/node:/);
    }

    const { handle } = makeHandle(golden.keys.device.seedHex, 'device');
    const unkCtx = await sign('classrup/unknown/v1', { a: 1 }, handle, { inline: true });
    expect(unkCtx.ok).toBe(false);
    if (!unkCtx.ok) expect(unkCtx.error.code).toBe('SECURITY_CONTEXT_MISMATCH');

    // Raw key bytes or object carrying secretKey passed to sign must be refused
    const rawKeyBytes = hexToBytes(golden.keys.device.seedHex);
    const rawRefused = await sign('classrup/consent/v1', consentPayload(4), rawKeyBytes as unknown as KeyHandle, { inline: true });
    expect(rawRefused.ok).toBe(false);

    const leakedHandle = { ...handle, secretKey: rawKeyBytes } as unknown as KeyHandle;
    const leakedRefused = await sign('classrup/consent/v1', consentPayload(4), leakedHandle, { inline: true });
    expect(leakedRefused.ok).toBe(false);

    // Wrong key role refused
    const { handle: rootHandle } = makeHandle(golden.keys.root.seedHex, 'root');
    const roleRefused = await sign('classrup/consent/v1', consentPayload(4), rootHandle, { inline: true });
    expect(roleRefused.ok).toBe(false);
    if (!roleRefused.ok) expect(roleRefused.error.code).toBe('SECURITY_CONTEXT_MISMATCH');
  });

  it('TEST-PS-130-09.T08 handles missing, throwing, or late keyStatus and hostile envelope/expectation inputs without throwing', async () => {
    const { handle, pub, kid } = makeHandle(golden.keys.device.seedHex, 'device');
    const signed = unwrap(await sign('classrup/consent/v1', consentPayload(4), handle, { inline: true, signedAt: FIXED_NOW_ISO }));

    for (const badStatus of [
      undefined,
      null,
      () => { throw new Error('status lookup crashed'); },
      Promise.reject(new Error('network timeout')),
      new Promise<KeyStatusInput>(() => {}), // never resolves -> late
    ]) {
      const res = await verify(
        signed,
        { expectedContext: 'classrup/consent/v1' },
        badStatus as never,
        undefined,
        { now: FIXED_NOW_MS, keyStatusTimeoutMs: 10 },
      );
      expect(res.accepted).toBe(false);
      expect(res.keyStatus).toBe('unknown');
      expect(res.freshnessClass).toBe('unknown');
      expect(res.reason).toBe('SECURITY_SIGNER_UNKNOWN');
    }

    // Hostile envelope inputs
    for (const hostile of [null, undefined, 42, [], 'not-json', '{"__proto__":{}}', `{"v":1,"ctx":"classrup/consent/v1","kid":"${kid}","alg":"ed25519","signedAt":"bad","payloadHash":"bad","sig":"!!"}`]) {
      const res = await verify(hostile, { expectedContext: 'classrup/consent/v1' }, undefined, undefined, { now: FIXED_NOW_MS });
      expect(res.accepted).toBe(false);
    }

    // MEDIUM-3: NaN / Infinity now in sign() returns VALIDATION_FAILED without throwing RangeError
    const nanNowSign = await sign('classrup/consent/v1', consentPayload(4), handle, { now: Number.NaN });
    expect(nanNowSign.ok).toBe(false);
    if (!nanNowSign.ok) expect(nanNowSign.error.code).toBe('VALIDATION_FAILED');

    // MEDIUM-3: null/invalid expectations passed to verify() never throws TypeError
    for (const badExp of [null, undefined, {}, { expectedContext: 42 }]) {
      const expRes = await verify(signed, badExp as never, activeStatus(pub, kid), undefined, { now: FIXED_NOW_MS });
      expect(expRes.accepted).toBe(false);
      expect(expRes.reason).toBe('SECURITY_CONTEXT_MISMATCH');
    }

    // MEDIUM-3: raw string envelope exceeding > 80 KiB returns PAYLOAD_TOO_LARGE
    const hugeRawEnv = JSON.stringify({ ...signed, payload: { ...consentPayload(4), pad: 'a'.repeat(85 * 1024) } });
    const hugeRawRes = await verify(hugeRawEnv, { expectedContext: 'classrup/consent/v1' }, activeStatus(pub, kid), undefined, { now: FIXED_NOW_MS });
    expect(hugeRawRes.accepted).toBe(false);
    expect(hugeRawRes.reason).toBe('PAYLOAD_TOO_LARGE');
  });

  it('TEST-PS-130-09.T09 signs deterministically and verifies stored consent envelopes without side effects', async () => {
    const { handle, pub, kid } = makeHandle(golden.keys.device.seedHex, 'device');
    const payload = consentPayload(4);
    const e1 = unwrap(await sign('classrup/consent/v1', payload, handle, { inline: true, signedAt: FIXED_NOW_ISO }));
    const e2 = unwrap(await sign('classrup/consent/v1', payload, handle, { inline: true, signedAt: FIXED_NOW_ISO }));
    expect(jcs(e1)).toBe(jcs(e2));

    const stored = JSON.parse(JSON.stringify(e1));
    const v1 = await verify(stored, { expectedContext: 'classrup/consent/v1', expectedBinding: payload }, activeStatus(pub, kid), undefined, { now: FIXED_NOW_MS });
    const v2 = await verify(stored, { expectedContext: 'classrup/consent/v1', expectedBinding: payload }, activeStatus(pub, kid), undefined, { now: FIXED_NOW_MS });
    expect(v1).toEqual(v2);
    expect(v1.accepted).toBe(true);
  });

  it('TEST-PS-130-09.T10 provides honesty text in all shipped locales without claiming delivery or handover and freezes inventory', () => {
    expect(Object.keys(SIGNATURE_HONESTY_NOTES).sort()).toEqual(['de', 'en', 'es', 'fr']);
    for (const [locale, text] of Object.entries(SIGNATURE_HONESTY_NOTES)) {
      expect(text.trim().length, locale).toBeGreaterThan(20);
      expect(text.toLowerCase()).not.toMatch(/\bproves?\s+(delivery|handover|payment|identity)\b/);
    }
    const inv = inventory();
    expect(Object.isFrozen(inv)).toBe(true);
    expect(Object.isFrozen(inv[0])).toBe(true);
    expect(() => { (inv as unknown as InventoryEntry[]).push({} as InventoryEntry); }).toThrow();
  });

  it('TEST-PS-130-09.T11 meets verification latency budget on 4 KiB payloads and exports metrics & sanitized logs', async () => {
    const { handle, pub, kid } = makeHandle(golden.keys.device.seedHex, 'device');
    const largePayload = { ...consentPayload(4), details: 'a'.repeat(3800) };
    const signed = unwrap(await sign('classrup/consent/v1', largePayload, handle, { inline: true, signedAt: FIXED_NOW_ISO }));

    const metrics = createMetricsRegistry();
    const ring = createRingBufferSink(100);
    const logger = createLogger({ sink: ring.sink, clock: createSystemClock(), level: 'warn' });
    const status = activeStatus(pub, kid, 'fresh');

    // Warm JIT before steady-state measurement
    for (let i = 0; i < 15; i++) {
      const w = await verify(signed, { expectedContext: 'classrup/consent/v1', expectedBinding: largePayload }, status, undefined, {
        now: FIXED_NOW_MS,
      });
      expect(w.accepted).toBe(true);
    }

    const durations: number[] = [];
    const iterations = 250;
    const cpuStart = process.cpuUsage();
    const totalStart = performance.now();
    for (let i = 0; i < iterations; i++) {
      const start = performance.now();
      const res = await verify(signed, { expectedContext: 'classrup/consent/v1', expectedBinding: largePayload }, status, undefined, {
        now: FIXED_NOW_MS,
        observability: { metrics, logger, correlationId: `corr-${i}` },
      });
      durations.push(performance.now() - start);
      expect(res.accepted).toBe(true);
    }
    const totalWallMs = performance.now() - totalStart;
    const cpuDelta = process.cpuUsage(cpuStart);
    const cpuPerVerifyMs = (cpuDelta.user + cpuDelta.system) / 1000 / iterations;
    // Also trigger one not_accepted verification to verify metric + redacted log output
    await verify(signed, { expectedContext: 'classrup/receipt/v1' }, status, undefined, {
      now: FIXED_NOW_MS,
      observability: { metrics, logger, correlationId: 'corr-bad' },
    });

    durations.sort((a, b) => a - b);
    const p50 = durations[Math.floor(durations.length * 0.5)] ?? 0;
    expect(p50).toBeLessThanOrEqual(5); // desktop <= 5 ms budget (and <= 25 ms Moto G)
    expect(cpuPerVerifyMs).toBeLessThanOrEqual(5);
    expect(totalWallMs / iterations).toBeLessThanOrEqual(5);

    const rendered = metrics.render();
    expect(rendered).toContain('classrup_security_signature_verifications_total');
    expect(rendered).toContain('classrup_security_signature_verify_ms');
    expect(rendered).toContain('classrup_security_signature_freshness_total');
    expect(ring.lines().length).toBe(1);
    const logLine = ring.records()[0]!;
    expect(logLine['msg']).toBe('signature.not_accepted');
    expect(logLine['code']).toBe('SECURITY_CONTEXT_MISMATCH');
    expect(JSON.stringify(logLine)).not.toContain(kid);
    expect(JSON.stringify(logLine)).not.toContain(signed.sig);
  });

  it('TEST-PS-130-09.T12 verifies every PS-130 requirement in module.spec.yaml maps to a test ID and fixtures exist', () => {
    const specRaw = readFileSync(join(ROOT, '16_Security/02_cryptography/mod_signatures/module.spec.yaml'), 'utf8');
    const specDoc = parseYaml(specRaw) as {
      id: string;
      processes: Record<string, { requirements?: string[]; tests?: string[] }>;
    };
    expect(specDoc.id).toBe('F16.S02.M03');

    const localSrc = readFileSync(join(SIGNATURES_DIR, 'signatures.test.ts'), 'utf8');
    const fedSrc = readFileSync(join(ROOT, 'packages/federation/src/protocol/signatures/signatures.test.ts'), 'utf8');
    const combinedTestIds = new Set<string>();
    for (const src of [localSrc, fedSrc]) {
      for (const m of src.matchAll(/TEST-PS-130-09\.T\d\d/g)) combinedTestIds.add(m[0]);
    }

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
          .map(([tid]) => `TEST-PS-130-09.${tid}`);
        expect(mapped.length, `Unmapped PS-130 requirement ${localReq}`).toBeGreaterThan(0);
        for (const tid of mapped) {
          expect(combinedTestIds.has(tid), `Missing test case ${tid} for ${localReq}`).toBe(true);
        }
      }
    }
    expect(totalReqs).toBe(34);

    for (const f of ['rfc8785.json', 'rfc8032.json', 'rfc9421.json', 'envelope-golden.json']) {
      const p = join(ROOT, 'tests/fixtures/federation', f);
      expect(existsSync(p), `Missing fixture ${f}`).toBe(true);
      expect(readFileSync(p, 'utf8').length).toBeGreaterThan(10);
    }
  });

  it('TEST-PS-130-09.T13 exports and re-verifies consents in a fresh vault holding no private keys and handles version downgrade', async () => {
    const { handle, pub, kid } = makeHandle(golden.keys.device.seedHex, 'device');
    const payload = consentPayload(7);
    const env = unwrap(await sign('classrup/consent/v1', payload, handle, { inline: true, signedAt: FIXED_NOW_ISO }));
    const exportedJson = JSON.stringify(env);

    // Fresh context: only public key + key status, no private key handle
    const imported = JSON.parse(exportedJson) as unknown;
    const res = await verify(imported, { expectedContext: 'classrup/consent/v1', expectedBinding: payload }, activeStatus(pub, kid), undefined, { now: FIXED_NOW_MS });
    expect(res.accepted).toBe(true);

    const downgraded = { ...(imported as Record<string, unknown>), v: 99 };
    const downRes = await verify(downgraded, { expectedContext: 'classrup/consent/v1' }, activeStatus(pub, kid), undefined, { now: FIXED_NOW_MS });
    expect(downRes.accepted).toBe(false);
    expect(downRes.reason).toBe('UNSUPPORTED_SCHEMA_VERSION');
  });

  it('TEST-PS-130-09.T14 scans all module.spec.yaml signing prefixes against inventory and enforces prefix-ambiguity & challenge rules', () => {
    const entries = inventory();
    expect(findPrefixConflicts(entries)).toEqual([]);

    // Scan every module.spec.yaml in repo
    const prefixesInSpecs = new Set<string>();
    const walkSpecs = (dir: string): void => {
      for (const ent of readdirSync(dir, { withFileTypes: true })) {
        if (ent.name === 'node_modules' || ent.name === '.git' || ent.name === 'dist' || ent.name === 'target') continue;
        const p = join(dir, ent.name);
        if (ent.isDirectory()) walkSpecs(p);
        else if (ent.name === 'module.spec.yaml') {
          const txt = readFileSync(p, 'utf8');
          for (const m of txt.matchAll(/classrup-[a-z0-9-]+:v\d+|classrup\/[a-z0-9-]+\/v\d+/g)) {
            prefixesInSpecs.add(m[0]);
          }
        }
      }
    };
    walkSpecs(ROOT);

    // Explicitly removed/example entries mentioned only in notes of mod_signatures:
    const nonActive = new Set(['classrup/attestation/v1', 'classrup/consent/v2']);
    const activeSpecPrefixes = [...prefixesInSpecs].filter((p) => !nonActive.has(p));
    const invPrefixes = new Set(entries.map((e) => e.prefix));
    for (const p of activeSpecPrefixes) {
      expect(invPrefixes.has(p), `Missing prefix in inventory: ${p}`).toBe(true);
    }

    // Proposed challenge without expiry / without maxExpirySeconds / exceeding cap (LOW-1)
    const baseChallenge: InventoryEntry = {
      id: 'bad-challenge',
      prefix: 'classrup-bad-challenge:v1',
      kind: 'challenge',
      owner: 'F07.S01.M02',
      signer: 'device key',
      leadingBytes: 'classrup-bad-challenge:v1:',
      isChallengeOrRequest: true,
      audience: 'relayId',
      nonce: 'nonce',
    };
    expect(findPrefixConflicts([...entries, baseChallenge]).length).toBeGreaterThan(0);
    expect(findPrefixConflicts([...entries, { ...baseChallenge, expiry: '120 s' }]).length).toBeGreaterThan(0);
    expect(findPrefixConflicts([...entries, { ...baseChallenge, maxExpirySeconds: 60 }]).length).toBeGreaterThan(0);
    expect(
      findPrefixConflicts([
        ...entries,
        { ...baseChallenge, kind: 'raw_prefix', expiry: '180 s', maxExpirySeconds: 180 },
      ]).length,
    ).toBeGreaterThan(0);
    expect(
      findPrefixConflicts([
        ...entries,
        {
          id: 'bad-req-expiry',
          prefix: 'classrup/bad-request/v1',
          kind: 'request',
          owner: 'F11.S01.M03',
          signer: 'device key',
          leadingBytes: '"x-bad":',
          isChallengeOrRequest: true,
          audience: '@target-uri',
          nonce: 'nonce',
          expiry: '301 s',
          maxExpirySeconds: 301,
        },
      ]).length,
    ).toBeGreaterThan(0);

    // Proposed entry that prefixes an existing entry is refused
    const badPrefix: InventoryEntry = {
      id: 'bad-prefix',
      prefix: 'classrup/consent',
      kind: 'envelope_context',
      owner: 'F08.S02.M02',
      signer: 'device key',
      leadingBytes: '{"alg":"ed25519","ctx":"classrup/consent',
      maxBytes: 65536,
    };
    expect(findPrefixConflicts([...entries, badPrefix]).length).toBeGreaterThan(0);
  });

  it('TEST-PS-130-09.T15 verifies hash-only envelope with right payload, different payload, and missing payload', async () => {
    const { handle, pub, kid } = makeHandle(golden.keys.device.seedHex, 'device');
    const payload = consentPayload(4);
    const hashOnly = unwrap(await sign('classrup/consent/v1', payload, handle, { inline: false, signedAt: FIXED_NOW_ISO }));
    expect(hashOnly.payload).toBeUndefined();

    const okRes = await verify(hashOnly, { expectedContext: 'classrup/consent/v1', expectedBinding: payload }, activeStatus(pub, kid), payload, { now: FIXED_NOW_MS });
    expect(okRes.accepted).toBe(true);

    const diffRes = await verify(hashOnly, { expectedContext: 'classrup/consent/v1' }, activeStatus(pub, kid), consentPayload(5), { now: FIXED_NOW_MS });
    expect(diffRes.accepted).toBe(false);
    expect(diffRes.reason).toBe('SECURITY_PAYLOAD_HASH_MISMATCH');

    const missingRes = await verify(hashOnly, { expectedContext: 'classrup/consent/v1' }, activeStatus(pub, kid), undefined, { now: FIXED_NOW_MS });
    expect(missingRes.accepted).toBe(false);
    expect(missingRes.reason).toBe('SECURITY_PAYLOAD_HASH_MISMATCH');
  });

  it('TEST-PS-130-09.T17 verifies the shared F08.S02.M02 consent known-answer vector in header form', async () => {
    const { envelope, payload, headerCanonical } = golden.securityEnvelopes.consentHashOnly;
    const pub = decodeBase64url(golden.keys.device.publicKeyBase64url, 32);
    const kid = golden.keys.device.kid;
    expect(
      jcs({
        v: envelope.v,
        ctx: envelope.ctx,
        kid: envelope.kid,
        alg: envelope.alg,
        signedAt: envelope.signedAt,
        payloadHash: envelope.payloadHash,
      }),
    ).toBe(headerCanonical);

    const res = await verify(
      envelope,
      {
        expectedContext: 'classrup/consent/v1',
        expectedBinding: {
          subjectType: payload['subjectType'],
          subjectRef: payload['subjectRef'],
          subjectRevision: payload['subjectRevision'],
          subjectRevisionHash: payload['subjectRevisionHash'],
          statementKey: payload['statementKey'],
        },
      },
      activeStatus(pub, kid),
      payload,
      { now: FIXED_NOW_MS },
    );
    expect(res.accepted).toBe(true);
  });

  it('TEST-PS-130-09.T18 confirms import graph has no key registry or identity code', () => {
    const files = readdirSync(SIGNATURES_DIR).filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts'));
    for (const f of files) {
      const src = readFileSync(join(SIGNATURES_DIR, f), 'utf8');
      expect(src).not.toMatch(/@classrup\/identity|@classrup\/federation|mod_management|keyrecord/);
    }
  });

  it('TEST-PS-130-09.T19 handles finalListed for account_deleted revocations vs non-listed and active keys', async () => {
    const { handle, pub, kid } = makeHandle(golden.keys.device.seedHex, 'device');
    const c1 = unwrap(await sign('classrup/consent/v1', consentPayload(1), handle, { inline: true, signedAt: FIXED_NOW_ISO }));
    const c3 = unwrap(await sign('classrup/consent/v1', consentPayload(3), handle, { inline: true, signedAt: FIXED_NOW_ISO }));

    const r1 = await verify(
      c1,
      { expectedContext: 'classrup/consent/v1' },
      { ...activeStatus(pub, kid), status: 'revoked', revocationReason: 'account_deleted', finalListed: true },
      undefined,
      { now: FIXED_NOW_MS },
    );
    expect(r1.accepted).toBe(true);
    expect(r1.keyStatus).toBe('revoked');
    expect(r1.flags).toContain('finalStatement');

    const r3 = await verify(
      c3,
      { expectedContext: 'classrup/consent/v1' },
      { ...activeStatus(pub, kid), status: 'revoked', revocationReason: 'account_deleted', finalListed: false },
      undefined,
      { now: FIXED_NOW_MS },
    );
    expect(r3.accepted).toBe(false);
    expect(r3.reason).toBe('SECURITY_KEY_REVOKED');

    const rActive = await verify(
      c1,
      { expectedContext: 'classrup/consent/v1' },
      { ...activeStatus(pub, kid), status: 'active', finalListed: true },
      undefined,
      { now: FIXED_NOW_MS },
    );
    expect(rActive.accepted).toBe(true);
    expect(rActive.flags).not.toContain('finalStatement');
  });

  it('TEST-PS-130-09.T20 validates inventory entry for classrup/receipt/v1 and verifies receipt with 7.5 KiB keyLink chain', async () => {
    const entry = inventory().find((e) => e.prefix === 'classrup/receipt/v1');
    expect(entry).toBeDefined();
    expect(entry?.payloadSchema).toBe('classrup.commerce.receipt/v1');
    expect(entry?.bindingFields).toEqual(['claimCid', 'dealId', 'contextCid']);
    expect(entry?.maxBytes).toBe(65536);

    const { envelope, payload, keyLinkBytes } = golden.securityEnvelopes.receiptWithKeyLink;
    expect(keyLinkBytes).toBeGreaterThanOrEqual(7500);
    const pub = decodeBase64url(golden.keys.device.publicKeyBase64url, 32);
    const kid = golden.keys.device.kid;

    const res = await verify(
      envelope,
      {
        expectedContext: 'classrup/receipt/v1',
        expectedBinding: {
          claimCid: payload['claimCid'],
          dealId: payload['dealId'],
          contextCid: payload['contextCid'],
        },
      },
      activeStatus(pub, kid),
      undefined,
      { now: FIXED_NOW_MS },
    );
    expect(res.accepted).toBe(true);

    // Sanity check receipt signing via handle too
    const { handle } = makeHandle(golden.keys.device.seedHex, 'device');
    const rSigned = unwrap(await sign('classrup/receipt/v1', receiptPayload(), handle, { inline: true, signedAt: FIXED_NOW_ISO }));
    expect(rSigned.ctx).toBe('classrup/receipt/v1');
    expect(securitySignatureErrors.has('SECURITY_SIGNATURE_INVALID')).toBe(true);
    expect(sha256(new Uint8Array(0)).length).toBe(32);
    expect(didFromPublicKey(pub)).toBe(golden.keys.device.did);
  });
});
