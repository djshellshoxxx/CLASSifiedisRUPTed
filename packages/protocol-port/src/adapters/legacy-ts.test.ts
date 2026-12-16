import { ed25519GetPublicKey, encodeBase64url } from '@classrup/federation';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { TEMPORARY_ADAPTER, createLegacyTsPort, type EnvelopeDraft, type ProtocolPort } from '../index.ts';

const port: ProtocolPort = createLegacyTsPort();
const SEED = Uint8Array.from({ length: 32 }, (_, i) => i);
const OTHER_SEED = Uint8Array.from({ length: 32 }, (_, i) => 0xa0 + i);
const NOW = '2026-11-04T10:00:00.000Z';

async function authorOf(seed: Uint8Array): Promise<string> {
  const r = await port.didKeyEncode(ed25519GetPublicKey(seed));
  if (!r.ok) throw new Error('did encode failed');
  return r.value;
}

async function draft(overrides: Partial<EnvelopeDraft> = {}): Promise<EnvelopeDraft> {
  return {
    v: 1,
    type: 'classrup.bazaar.listing/v1',
    author: await authorOf(SEED),
    createdAt: NOW,
    seq: 1,
    prev: null,
    payload: { title: 'Bike', amountMinor: '4500', currency: 'EUR' },
    ext: { stream: 'pub', audience: 'public' },
    ...overrides,
  };
}

describe('TEMPORARY_ADAPTER registration', () => {
  it('declares the legacy adapter as temporary, owned, not SDK compliance, with replacement condition', () => {
    expect(TEMPORARY_ADAPTER).toEqual({
      id: 'legacy-ts',
      owner: 'app-integration',
      status: 'temporary',
      replacementCondition:
        'Rust SDK adapter passes runConformance() and diffPorts() with 0 diffs against tests/fixtures/federation corpus, then legacy adapter is removed',
      notSdkCompliance: true,
    });
    expect(Object.isFrozen(TEMPORARY_ADAPTER)).toBe(true);
  });

  it('info() identifies the adapter and reports no SDK version', async () => {
    const info = await port.info();
    expect(info.implementation).toBe(TEMPORARY_ADAPTER.id);
    expect(info.sdkVersion).toBeNull();
    expect(info.protocolVersion).toBe(1);
  });
});

describe('legacy-ts adapter: happy paths', () => {
  it('sign -> verify round trip, deterministic, and verify accepts string or UTF-8 bytes', async () => {
    const d = await draft();
    const s1 = await port.signEnvelope(d, SEED);
    const s2 = await port.signEnvelope(d, SEED);
    expect(s1.ok && s2.ok).toBe(true);
    if (!s1.ok || !s2.ok) return;
    expect(s1.value).toEqual(s2.value);
    expect(s1.value.cid).toMatch(/^sha256-[A-Za-z0-9_-]{43}$/);
    const wire = JSON.stringify(s1.value);
    const viaString = await port.verifyEnvelope(wire);
    const viaBytes = await port.verifyEnvelope(new TextEncoder().encode(wire));
    expect(viaString).toEqual({ ok: true, value: { cid: s1.value.cid, author: d.author, signerKey: d.author } });
    expect(viaBytes).toEqual(viaString);
    const cid = await port.cidOf(s1.value);
    expect(cid).toEqual({ ok: true, value: s1.value.cid });
  });

  it('does not freeze or otherwise mutate the caller draft (legacy deep-freezes payload in place; adapter detaches)', async () => {
    const d = await draft({ payload: { nested: { a: 1 }, list: [1, 2] } });
    const r = await port.signEnvelope(d, SEED);
    expect(r.ok).toBe(true);
    expect(Object.isFrozen(d.payload)).toBe(false);
    expect(Object.isFrozen((d.payload as { nested: object }).nested)).toBe(false);
    (d.payload as { nested: { a: number } }).nested.a = 2;
  });

  it('ext.crit: unknown critical extension rejected, accepted when listed in understoodExt', async () => {
    const d = await draft({ ext: { stream: 'pub', crit: ['x-feature'], 'x-feature': 1 } });
    const s = await port.signEnvelope(d, SEED);
    expect(s.ok).toBe(true);
    if (!s.ok) return;
    const wire = JSON.stringify(s.value);
    const bad = await port.verifyEnvelope(wire);
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.error.code).toBe('PORT_INVALID_INPUT');
    const good = await port.verifyEnvelope(wire, { understoodExt: ['x-feature'] });
    expect(good.ok).toBe(true);
  });
});

describe('legacy-ts adapter: failures are values, never throws', () => {
  it('maps legacy failures to PortErrorCode and keeps the legacy AppError as cause', async () => {
    const s = await port.signEnvelope(await draft(), SEED);
    if (!s.ok) throw new Error('sign failed');
    const wire = JSON.parse(JSON.stringify(s.value)) as Record<string, unknown>;

    const badCid = await port.verifyEnvelope(JSON.stringify({ ...wire, cid: `sha256-${'A'.repeat(43)}` }));
    expect(badCid.ok).toBe(false);
    if (!badCid.ok) {
      expect(badCid.error.code).toBe('PORT_CID_MISMATCH');
      expect((badCid.error.cause as { code: string }).code).toBe('FEDERATION_CID_MISMATCH');
      expect(badCid.error.message).toContain('FEDERATION_CID_MISMATCH');
    }

    const v2 = await port.verifyEnvelope(JSON.stringify({ ...wire, v: 2 }));
    expect(v2.ok === false && v2.error.code).toBe('PORT_UNSUPPORTED_VERSION');

    const sigFlip = await port.verifyEnvelope(JSON.stringify({ ...wire, sig: `${'A'.repeat(86)}` }));
    expect(sigFlip.ok === false && sigFlip.error.code).toBe('PORT_SIGNATURE_INVALID');
  });

  it('returns PORT_INVALID_INPUT for mistyped arguments instead of throwing', async () => {
    const hostile: [string, () => Promise<unknown>][] = [
      ['verify(undefined)', () => port.verifyEnvelope(undefined as never)],
      ['verify(123)', () => port.verifyEnvelope(123 as never)],
      ['verify(object)', () => port.verifyEnvelope({} as never)],
      ['verify(null)', () => port.verifyEnvelope(null as never)],
      ['sha256(string)', () => port.sha256Base64url('abc' as never)],
      ['sha256(undefined)', () => port.sha256Base64url(undefined as never)],
      ['didKeyEncode(string)', () => port.didKeyEncode('abc' as never)],
      ['didKeyDecode(number)', () => port.didKeyDecode(5 as never)],
      ['sign(short key)', async () => port.signEnvelope(await draft(), new Uint8Array(31))],
      ['sign(string key)', async () => port.signEnvelope(await draft(), 'k' as never)],
    ];
    for (const [name, call] of hostile) {
      const r = (await call()) as { ok: boolean; error?: { code: string } };
      expect(r.ok, name).toBe(false);
      expect(r.error?.code, name).toBe('PORT_INVALID_INPUT');
    }
  });

  it('returns PORT_NOT_CANONICAL for non-JSON canonicalize inputs and malformed wire', async () => {
    for (const v of [undefined, Number.NaN, Number.POSITIVE_INFINITY, () => 1, 1n, '\ud800']) {
      const r = await port.canonicalize(v);
      expect(r.ok, String(v)).toBe(false);
      if (!r.ok) expect(r.error.code).toBe('PORT_NOT_CANONICAL');
    }
    for (const wire of ['', '{', '[]', '{"a":1,"a":2}', 'null']) {
      const r = await port.verifyEnvelope(wire);
      expect(r.ok, wire).toBe(false);
      if (!r.ok) expect(r.error.code).toBe('PORT_NOT_CANONICAL');
    }
  });

  it('never leaks the secret key into error values', async () => {
    const secret = Uint8Array.from({ length: 32 }, (_, i) => 0x90 + i);
    const hex = Array.from(secret, (b) => b.toString(16).padStart(2, '0')).join('');
    const results = [
      await port.signEnvelope(await draft({ seq: 0 }), secret),
      await port.signEnvelope(await draft({ v: 2 as never }), secret),
      await port.signEnvelope(await draft({ author: 'did:key:bad' }), secret),
    ];
    for (const r of results) {
      expect(r.ok).toBe(false);
      const text = JSON.stringify(r);
      expect(text).not.toContain(hex);
      expect(text).not.toContain(encodeBase64url(secret));
    }
  });

  it('signs with the wrong key => verify says PORT_SIGNATURE_INVALID (author binding)', async () => {
    const s = await port.signEnvelope(await draft(), OTHER_SEED);
    if (!s.ok) throw new Error('sign failed');
    const v = await port.verifyEnvelope(JSON.stringify(s.value));
    expect(v.ok === false && v.error.code).toBe('PORT_SIGNATURE_INVALID');
  });
});

// Property tests: canonicalize is a pure function of the JSON *value*, not of key insertion order.
function score(key: string, salt: number): number {
  let h = salt | 0;
  for (let i = 0; i < key.length; i++) h = Math.imul(h ^ key.charCodeAt(i), 0x01000193);
  return h >>> 0;
}
function permuteKeys(value: unknown, salt: number): unknown {
  if (Array.isArray(value)) return value.map((v) => permuteKeys(v, salt));
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value).map(([k, v]) => [k, permuteKeys(v, salt)] as const);
    entries.sort((a, b) => score(a[0], salt) - score(b[0], salt) || (a[0] < b[0] ? -1 : 1));
    return Object.fromEntries(entries);
  }
  return value;
}

describe('property: canonicalize', () => {
  const json = fc.jsonValue({ maxDepth: 5 });

  it('is key-order invariant', async () => {
    await fc.assert(
      fc.asyncProperty(json, fc.integer(), async (v, salt) => {
        const a = await port.canonicalize(v);
        const b = await port.canonicalize(permuteKeys(v, salt));
        expect(a.ok).toBe(true);
        expect(b).toEqual(a);
      }),
      { numRuns: 300, seed: 20261216 },
    );
  });

  it('is deterministic and idempotent through parse', async () => {
    await fc.assert(
      fc.asyncProperty(json, async (v) => {
        const a = await port.canonicalize(v);
        const a2 = await port.canonicalize(v);
        expect(a2).toEqual(a);
        if (!a.ok) throw new Error('canonicalize failed on JSON value');
        const reparsed: unknown = JSON.parse(new TextDecoder().decode(a.value));
        const c = await port.canonicalize(reparsed);
        expect(c).toEqual(a);
      }),
      { numRuns: 300, seed: 20261217 },
    );
  });
});

describe('property: sha256Base64url and sign/verify', () => {
  it('sha256Base64url is deterministic, 43 chars unpadded base64url', async () => {
    await fc.assert(
      fc.asyncProperty(fc.uint8Array({ maxLength: 200 }), async (bytes) => {
        const a = await port.sha256Base64url(bytes);
        expect(a.ok).toBe(true);
        if (a.ok) expect(a.value).toMatch(/^[A-Za-z0-9_-]{43}$/);
        expect(await port.sha256Base64url(bytes)).toEqual(a);
      }),
      { numRuns: 100, seed: 20261218 },
    );
  });

  it('sign -> verify holds for arbitrary keys/payloads, and any payload edit is a PORT_CID_MISMATCH', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.uint8Array({ minLength: 32, maxLength: 32 }),
        fc.stringMatching(/^[a-z0-9]{1,20}$/),
        fc.integer({ min: 1, max: 10000 }),
        async (sk, title, seq) => {
          const author = await authorOf(sk);
          const s = await port.signEnvelope(await draft({ author, seq, prev: seq === 1 ? null : `sha256-${'B'.repeat(43)}`, payload: { title } }), sk);
          expect(s.ok).toBe(true);
          if (!s.ok) return;
          const wire = JSON.stringify(s.value);
          const v = await port.verifyEnvelope(wire);
          expect(v).toEqual({ ok: true, value: { cid: s.value.cid, author, signerKey: author } });
          const bad = await port.verifyEnvelope(JSON.stringify({ ...s.value, payload: { title: `${title}!` } }));
          expect(bad.ok === false && bad.error.code).toBe('PORT_CID_MISMATCH');
        },
      ),
      { numRuns: 25, seed: 20261219 },
    );
  });
});
