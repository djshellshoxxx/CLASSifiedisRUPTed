// CID + SHA-256 conformance and differential tests (DIV-03, DIV-05, CTR-FED-001:FED-7, CTR-ID-001:ID-9, CTR-ID-001:ID-3;
// IR-002, T-02, T-05 in docs/protocol). One digest, two text encodings: kernel sha256Hex / legacy envelope / consent statement
// use lowercase hex; security sha256Base64url / protocol cidOf / security payloadHash use unpadded base64url.
// Pins CURRENT behaviour: a row goes red when one side moves. Evidence only; synthetic data.
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { canonicalJson, sha256Hex, unwrap } from '../../packages/kernel/src/index.ts';
import {
  canonicalizeBytes,
  didFromPublicKey,
  ed25519GetPublicKey,
  ed25519Sign,
  encodeBase64url,
  payloadHashOf,
  sha256,
  sha256Base64url,
  sign as securitySign,
  verify as securityVerify,
  type KeyHandle,
  type KeyStatusInput,
  type StatementSigner,
} from '../../packages/security/src/index.ts';
import {
  cidOf,
  federationCryptoOps,
  parseStrict,
  signEnvelope,
  signProtocolEnvelope,
  verifyEnvelope,
  verifyProtocolEnvelope,
} from '../../packages/federation/src/index.ts';
import { canonicalRing, cycleKey, type MatchEdge } from '../../packages/mutiny/src/cycle_matching/index.ts';
import { cidSchema, signConsentStatement, statementSchema, type ConsentPayload } from '../../packages/comms/src/negotiation/consent/statement.ts';
import { bytesToHex, describeThrown, fuzz, hexToBytes, port, utf8 } from './support/protocol-impls.ts';

const REPLACEMENT = String.fromCharCode(0xfffd); // U+FFFD
const NOW_ISO = '2026-11-09T12:00:00.000Z';
const NOW = Date.parse(NOW_ISO);
const secretKey = Uint8Array.from({ length: 32 }, (_, i) => i);
const publicKey = ed25519GetPublicKey(secretKey);
const did = didFromPublicKey(publicKey);
const signer: StatementSigner = { principal: did, sign: async (b) => ed25519Sign(b, secretKey), lock() {} };
const legacyInput = { type: 'classrup.test.divergence/v1', createdAt: NOW_ISO, seq: 1, prev: null, payload: { note: 'synthetic' } };
const protocolDraft = { v: 1, type: legacyInput.type, author: did, createdAt: NOW_ISO, seq: 1, prev: null, payload: legacyInput.payload, ext: {} };

// ---- SHA-256 (DIV-05) ----
describe('DIV-05-sha256-encodings: kernel sha256Hex (WebCrypto, hex) vs security sha256 / sha256Base64url (noble) vs the port', () => {
  const NIST = [
    { text: '', hex: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855' },
    { text: 'abc', hex: 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad' },
  ] as const;

  it('DIV-05-sha256-encodings FIPS 180 vectors: kernel hex, security bytes, security base64url, port base64url all describe the same digest', async () => {
    for (const v of NIST) {
      expect(await sha256Hex(v.text)).toBe(v.hex);
      expect(bytesToHex(sha256(utf8(v.text)))).toBe(v.hex);
      const b64 = encodeBase64url(hexToBytes(v.hex));
      expect(sha256Base64url(utf8(v.text))).toBe(b64);
      expect(b64).toHaveLength(43);
      const viaPort = await port.sha256Base64url(utf8(v.text));
      expect(viaPort.ok && viaPort.value).toBe(b64);
      expect(federationCryptoOps.sha256Base64url(utf8(v.text))).toBe(b64);
    }
  });

  it('DIV-05-sha256-encodings property: for any well-formed text, base64url(hexToBytes(kernel hex)) === security sha256Base64url === port sha256Base64url', async () => {
    await fc.assert(
      fc.asyncProperty(fc.string({ unit: 'binary', maxLength: 64 }), async (text) => {
        const hex = await sha256Hex(text);
        expect(hex).toMatch(/^[0-9a-f]{64}$/);
        const b64 = sha256Base64url(utf8(text));
        expect(encodeBase64url(hexToBytes(hex))).toBe(b64);
        const viaPort = await port.sha256Base64url(utf8(text));
        expect(viaPort.ok && viaPort.value).toBe(b64);
      }),
      fuzz(150),
    );
  });

  it('DIV-05-sha256-encodings kernel sha256Hex is lossy on ill-formed text: a lone surrogate hashes exactly like U+FFFD (TextEncoder replacement), security hashes caller bytes', async () => {
    expect(await sha256Hex(String.fromCharCode(0xd800))).toBe(await sha256Hex(REPLACEMENT));
    expect(await sha256Hex(String.fromCharCode(0xdc00))).toBe(await sha256Hex(REPLACEMENT));
    // The JCS layer keeps the two apart (kernel escapes the surrogate in ASCII), so only the text->hash step collapses them.
    expect(canonicalJson(String.fromCharCode(0xd800))).not.toBe(canonicalJson(REPLACEMENT));
  });

  it('DIV-05-sha256-encodings port.sha256Base64url rejects a non-bytes argument as a value (PORT_INVALID_INPUT), security throws TypeError', async () => {
    const r = await port.sha256Base64url('abc' as unknown as Uint8Array);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('PORT_INVALID_INPUT');
    expect(() => sha256('abc' as unknown as Uint8Array)).toThrow(TypeError);
  });
});

describe('DIV-05-sha256-encodings mutiny cycleKey: the inline WebCrypto + btoa digest copy (T-05) equals the security primitive byte for byte', () => {
  const edge = (giverId: string, receiverId: string): MatchEdge => ({
    giverId,
    receiverId,
    inventoryItemId: `item-${giverId}`,
    listingCid: `listing-${giverId}`,
    wantCid: `want-${receiverId}`,
    valueMinor: '100',
    currency: 'CAD',
    distanceBucket: 0,
    wantCreatedAt: 0,
  });
  const ring = (...nodes: string[]): MatchEdge[] => nodes.map((n, i) => edge(n, nodes[(i + 1) % nodes.length] as string));

  it('DIV-05-sha256-encodings cycleKey === sha256Base64url(utf8(canonicalJson(canonicalRing(legs)))): unpadded base64url, 43 chars, same digest as security and the port', async () => {
    for (const nodes of [['a', 'b'], ['a', 'b', 'c'], ['p0', 'p1', 'p2', 'p3', 'p4', 'p5']]) {
      const legs = ring(...nodes);
      const key = await cycleKey(legs);
      const expected = sha256Base64url(utf8(canonicalJson(canonicalRing(legs))));
      expect(key).toBe(expected);
      expect(key).toMatch(/^[A-Za-z0-9_-]{43}$/);
      const viaPort = await port.sha256Base64url(utf8(canonicalJson(canonicalRing(legs))));
      expect(viaPort.ok && viaPort.value).toBe(key);
      // NOT a CID: no sha256- prefix, so it cannot be confused with cidOf output even though the digest encoding is the same.
      expect(key.startsWith('sha256-')).toBe(false);
    }
  });

  it('DIV-05-sha256-encodings property: cycleKey equals the security digest for arbitrary party names (rotation invariant, same bytes)', async () => {
    await fc.assert(
      fc.asyncProperty(fc.uniqueArray(fc.stringMatching(/^[a-z0-9]{1,6}$/), { minLength: 2, maxLength: 6 }), fc.nat(), async (names, rot) => {
        const legs = ring(...names);
        const rotated = [...legs.slice(rot % legs.length), ...legs.slice(0, rot % legs.length)];
        const expected = sha256Base64url(utf8(canonicalJson(canonicalRing(legs))));
        expect(await cycleKey(legs)).toBe(expected);
        expect(await cycleKey(rotated)).toBe(expected);
      }),
      fuzz(60),
    );
  });
});

// ---- CID formats (DIV-03) ----
describe('DIV-03-cid-encoding: which producer emits which text form, which consumer accepts it', () => {
  it('DIV-03-cid-encoding producers: legacy signEnvelope and consent statement emit hex, protocol cidOf / port.cidOf / security payloadHash emit base64url', async () => {
    const legacy = await signEnvelope(signer, legacyInput);
    expect(legacy.cid).toMatch(/^sha256-[0-9a-f]{64}$/);

    const protocolCid = unwrap(cidOf({ ...legacy }));
    expect(protocolCid).toMatch(/^sha256-[A-Za-z0-9_-]{43}$/);
    const viaPort = await port.cidOf(legacy);
    expect(viaPort.ok && viaPort.value).toBe(protocolCid);

    const payloadHash = unwrap(payloadHashOf({ note: 'synthetic' }));
    expect(payloadHash).toMatch(/^sha256-[A-Za-z0-9_-]{43}$/);

    const statement = await signConsentStatement(signer, {
      signerDid: did,
      signerKeyId: did,
      subjectType: 'bazaar_offer',
      subjectRef: '0192f430-0000-7000-8000-000000000001' as ConsentPayload['subjectRef'],
      subjectRevision: 1,
      subjectRevisionHash: 'a'.repeat(64),
      statementKey: 'consent.bazaar.offer.v1',
      statementTextHash: 'b'.repeat(64),
      signedAtClaim: NOW_ISO,
      kind: 'consent',
    });
    expect(statement.cid).toMatch(/^sha256-[0-9a-f]{64}$/);
    // Consent cid = sha256-hex of canonicalJson({payload, signature}); the same digest in base64url is NOT accepted by cidSchema.
    const digest = sha256(utf8(canonicalJson({ payload: statement.payload, signature: statement.signature })));
    expect(statement.cid).toBe(`sha256-${bytesToHex(digest)}`);
    const asBase64url = `sha256-${encodeBase64url(digest)}`;
    expect(cidSchema.safeParse(asBase64url).success).toBe(false);
    expect(statementSchema.safeParse({ ...statement, cid: asBase64url }).success).toBe(false);
  });

  // Candidates for ONE digest. `legacyGate` = what the legacy verifyEnvelope says when this text is placed in `cid`
  // ('Invalid envelope identity' = rejected by the CID regex; 'CID mismatch' = regex accepted, digest differs).
  const digestBytes = sha256(utf8('cid-table'));
  const HEX = bytesToHex(digestBytes);
  const B64 = encodeBase64url(digestBytes);
  const CANDIDATES: readonly { readonly name: string; readonly cid: string; readonly legacyGate: string; readonly commsCidSchema: boolean }[] = [
    { name: 'sha256-<64 lowercase hex>', cid: `sha256-${HEX}`, legacyGate: 'CID mismatch', commsCidSchema: true },
    { name: 'sha256-<43 base64url>', cid: `sha256-${B64}`, legacyGate: 'Invalid envelope identity', commsCidSchema: false },
    { name: 'sha256-<64 UPPERCASE hex>', cid: `sha256-${HEX.toUpperCase()}`, legacyGate: 'Invalid envelope identity', commsCidSchema: false },
    { name: 'sha256-<43 base64url> padded with =', cid: `sha256-${B64}=`, legacyGate: 'Invalid envelope identity', commsCidSchema: false },
    { name: 'sha256-<43 base64url> with trailing newline', cid: `sha256-${B64}\n`, legacyGate: 'Invalid envelope identity', commsCidSchema: false },
    { name: 'sha256-<64 hex> with trailing newline', cid: `sha256-${HEX}\n`, legacyGate: 'Invalid envelope identity', commsCidSchema: false },
    { name: 'sha256-<42 base64url>', cid: `sha256-${B64.slice(0, 42)}`, legacyGate: 'Invalid envelope identity', commsCidSchema: false },
    { name: 'sha256-<63 hex>', cid: `sha256-${HEX.slice(0, 63)}`, legacyGate: 'Invalid envelope identity', commsCidSchema: false },
    { name: 'sha256:<64 hex> (colon)', cid: `sha256:${HEX}`, legacyGate: 'Invalid envelope identity', commsCidSchema: false },
    { name: 'SHA256-<64 hex> (upper prefix)', cid: `SHA256-${HEX}`, legacyGate: 'Invalid envelope identity', commsCidSchema: false },
    { name: '<64 hex> without prefix', cid: HEX, legacyGate: 'Invalid envelope identity', commsCidSchema: false },
    { name: 'empty string', cid: '', legacyGate: 'Invalid envelope identity', commsCidSchema: false },
  ];

  for (const c of CANDIDATES) {
    it(`DIV-03-cid-encoding acceptance table: ${c.name}`, async () => {
      const legacy = await signEnvelope(signer, legacyInput);
      await expect(verifyEnvelope({ ...legacy, cid: c.cid }, { now: NOW })).rejects.toThrowError(new Error(c.legacyGate));
      expect(cidSchema.safeParse(c.cid).success, 'comms cidSchema').toBe(c.commsCidSchema);
      // Protocol path: NO candidate is accepted as a replacement cid (cid mismatch or malformed both give FEDERATION_CID_MISMATCH).
      const protocol = unwrap(signProtocolEnvelope(protocolDraft, secretKey));
      const res = verifyProtocolEnvelope(unwrap(parseStrict(JSON.stringify({ ...protocol, cid: c.cid }))));
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.error.code).toBe('FEDERATION_CID_MISMATCH');
    });
  }

  it('DIV-03-cid-encoding security verify accepts only the base64url payloadHash; the same digest in hex is refused (SECURITY_SIGNATURE_INVALID)', async () => {
    const kid = sha256Base64url(publicKey);
    const handle: KeyHandle = { kid, role: 'device', publicKey, sign: (bytes) => ed25519Sign(bytes, secretKey) };
    const status: KeyStatusInput = { status: 'active', keyId: kid, publicKey, freshnessClass: 'fresh', freshnessCheckedAt: NOW_ISO, freshnessIssuedAt: NOW_ISO };
    const consent = {
      subjectType: 'mutiny_cycle',
      subjectRef: '0192f430-0000-7000-8000-000000000001',
      subjectRevision: 4,
      subjectRevisionHash: 'sha256-n4bQgYhMfWWaL-qgxVrQFaO_TxsrC4Is0V1sFbDwCgg',
      statementKey: 'consent.mutiny.cycle.commit.v1',
    };
    const signed = unwrap(await securitySign('classrup/consent/v1', consent, handle, { inline: true, signedAt: NOW_ISO }));
    const expectations = { expectedContext: 'classrup/consent/v1' };
    expect((await securityVerify(signed, expectations, status, undefined, { now: NOW })).accepted).toBe(true);
    const hexForm = `sha256-${bytesToHex(sha256(canonicalizeBytes(consent, { rejectFloats: true })))}`;
    expect(signed.payloadHash).toBe(`sha256-${encodeBase64url(hexToBytes(hexForm.slice(7)))}`);
    const refused = await securityVerify({ ...signed, payloadHash: hexForm }, expectations, status, undefined, { now: NOW });
    expect(refused.accepted).toBe(false);
    expect(refused.reason).toBe('SECURITY_SIGNATURE_INVALID');
    expect(refused.payloadHashOk).toBe(false);
  });

  it('DIV-03-cid-encoding legacy envelope and protocol envelope disagree on every body field but share the digest: protocol cid == base64url(legacy hex cid), both ways rejected cross-path', async () => {
    const legacy = await signEnvelope(signer, legacyInput);
    expect(`sha256-${encodeBase64url(hexToBytes(legacy.cid.slice(7)))}`).toBe(unwrap(cidOf({ ...legacy })));
    // legacy verify on a protocol-signed envelope and the reverse: already pinned in protocol-divergence.test.ts; here the codes.
    const protocol = unwrap(signProtocolEnvelope(protocolDraft, secretKey));
    await expect(verifyEnvelope(protocol, { now: NOW })).rejects.toThrowError(new Error('Invalid envelope identity'));
    const res = verifyProtocolEnvelope(unwrap(parseStrict(JSON.stringify(legacy))));
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.code).toBe('FEDERATION_CID_MISMATCH');
  });

  it('DIV-03-cid-encoding property: for any JSON payload, legacy hex cid and protocol base64url cid are the same SHA-256 digest', async () => {
    const payloadArb = fc.oneof(
      fc.constant(null),
      fc.boolean(),
      fc.integer(),
      fc.string({ unit: 'binary', maxLength: 16 }),
      fc.dictionary(fc.string({ unit: 'binary', minLength: 1, maxLength: 6 }), fc.oneof(fc.integer(), fc.string({ maxLength: 8 }), fc.constant(null)), { maxKeys: 4 }),
      fc.array(fc.oneof(fc.integer(), fc.boolean(), fc.double({ noNaN: true, noDefaultInfinity: true })), { maxLength: 5 }),
    );
    await fc.assert(
      fc.asyncProperty(payloadArb, async (payload) => {
        const legacy = await signEnvelope(signer, { ...legacyInput, payload });
        const protocolCid = unwrap(cidOf({ ...legacy }));
        expect(protocolCid).toBe(`sha256-${encodeBase64url(hexToBytes(legacy.cid.slice(7)))}`);
        const viaPort = await port.cidOf(legacy);
        expect(viaPort.ok && viaPort.value).toBe(protocolCid);
      }),
      fuzz(60),
    );
  });
});

// ---- Normative CID rule (FED-7 / ID-9) recomputed independently of cidOf ----
describe('CTR-FED-001:FED-7 / CTR-ID-001:ID-9 cid = sha256- + base64url(SHA-256(JCS(envelope minus sig and cid)))', () => {
  const independentCid = (envelope: Record<string, unknown>): string => {
    const body: Record<string, unknown> = {};
    for (const k of Object.keys(envelope)) if (k !== 'cid' && k !== 'sig') body[k] = envelope[k];
    return `sha256-${sha256Base64url(canonicalizeBytes(body))}`;
  };

  it('CTR-FED-001:FED-7 signProtocolEnvelope output: cid equals the independently recomputed rule; cidOf and port.cidOf agree', async () => {
    const env = unwrap(signProtocolEnvelope(protocolDraft, secretKey));
    expect(env.cid).toBe(independentCid({ ...env }));
    expect(unwrap(cidOf({ ...env }))).toBe(env.cid);
    const viaPort = await port.cidOf(env);
    expect(viaPort.ok && viaPort.value).toBe(env.cid);
  });

  it('CTR-ID-001:ID-9 cidOf ignores cid and sig in its input, ignores key order, and hashes unknown top-level members', async () => {
    const env = unwrap(signProtocolEnvelope(protocolDraft, secretKey));
    const reordered = Object.fromEntries(Object.entries(env).reverse());
    expect(unwrap(cidOf({ ...env, cid: 'garbage', sig: 'garbage' }))).toBe(env.cid);
    expect(unwrap(cidOf(reordered))).toBe(env.cid);
    const withUnknown = { ...env, extraMember: 1 };
    expect(unwrap(cidOf(withUnknown))).not.toBe(env.cid);
    expect(unwrap(cidOf(withUnknown))).toBe(independentCid(withUnknown));
    const viaPort = await port.cidOf(withUnknown);
    expect(viaPort.ok && viaPort.value).toBe(independentCid(withUnknown));
  });

  it('CTR-FED-001:FED-7 the signature covers the cid and every body field: a tampered body with a RECOMPUTED cid fails the signature (FED_SIGNATURE_INVALID), not the cid check', () => {
    const env = unwrap(signProtocolEnvelope(protocolDraft, secretKey));
    const tampered = { ...env, payload: { note: 'tampered' } };
    const fixedCid = unwrap(cidOf(tampered));
    expect(fixedCid).not.toBe(env.cid);
    const res = verifyProtocolEnvelope(unwrap(parseStrict(JSON.stringify({ ...tampered, cid: fixedCid }))));
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.code).toBe('FED_SIGNATURE_INVALID');
    // And swapping ONLY the cid (body untouched, signature untouched) is a cid failure, never an accept.
    const swapped = verifyProtocolEnvelope(unwrap(parseStrict(JSON.stringify({ ...env, cid: fixedCid }))));
    expect(swapped.ok).toBe(false);
    if (!swapped.ok) expect(swapped.error.code).toBe('FEDERATION_CID_MISMATCH');
  });

  it('CTR-ID-001:ID-3 (superseded by ID-9) payload-only cid is NOT what any implementation computes: cid over JCS(payload) differs from the envelope cid', () => {
    const env = unwrap(signProtocolEnvelope(protocolDraft, secretKey));
    const payloadOnly = `sha256-${sha256Base64url(canonicalizeBytes(env.payload))}`;
    expect(payloadOnly).not.toBe(env.cid);
  });

  it('CTR-FED-001:FED-7 cidOf is total: non-JSON input is a value (FEDERATION_ENVELOPE_NOT_CANONICALIZABLE), never a throw', () => {
    for (const bad of [{ ...protocolDraft, payload: { x: undefined } }, { ...protocolDraft, payload: 1n }, { ...protocolDraft, createdAt: String.fromCharCode(0xd800) }]) {
      const r = (() => {
        try {
          return cidOf(bad as unknown as Record<string, unknown>);
        } catch (e) {
          return describeThrown(e);
        }
      })();
      expect(typeof r === 'string' ? r : r.ok ? 'ok' : r.error.code).toBe('FEDERATION_ENVELOPE_NOT_CANONICALIZABLE');
    }
  });
});
