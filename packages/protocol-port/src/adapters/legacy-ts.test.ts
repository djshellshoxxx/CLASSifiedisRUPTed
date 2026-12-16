import { ed25519GetPublicKey, encodeBase64url } from '@classrup/federation';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { TEMPORARY_ADAPTER, UNPINNED_LEGACY_BEHAVIOURS, createLegacyTsPort, type EnvelopeDraft, type ProtocolPort } from '../index.ts';
import { classifyThrow } from './legacy-ts.ts';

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
    expect(viaString).toEqual({ ok: true, value: { cid: s1.value.cid, author: d.author, signerKey: d.author, signerIsAuthor: true } });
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
    if (!bad.ok) expect(bad.error.code).toBe('PORT_EXT_REJECTED');
    const good = await port.verifyEnvelope(wire, { understoodExt: ['x-feature'] });
    expect(good.ok).toBe(true);
  });

  it('ext rule violations: the SAME legacy verdict is a caller bug on sign and a wire verdict on verify', async () => {
    const bad = await draft({ ext: { stream: 'pub', crit: [] } });
    const s = await port.signEnvelope(bad, SEED);
    expect(s.ok === false && s.error.code).toBe('PORT_INVALID_INPUT'); // caller built it: caller bug
    const good = await port.signEnvelope(await draft(), SEED);
    if (!good.ok) throw new Error('sign failed');
    const wire = JSON.parse(JSON.stringify(good.value)) as Record<string, unknown>;
    wire['ext'] = { stream: 'pub', crit: [] }; // remote peer built it: a verdict about hostile input
    const v = await port.verifyEnvelope(JSON.stringify(wire));
    expect(v.ok === false && v.error.code).toBe('PORT_EXT_REJECTED');
  });
});

describe('author is a CLAIM: signerIsAuthor', () => {
  const ATTACKER = Uint8Array.from({ length: 32 }, (_, i) => 0x40 + i);

  it('author signs itself => signerIsAuthor true', async () => {
    const s = await port.signEnvelope(await draft(), SEED);
    if (!s.ok) throw new Error('sign failed');
    const v = await port.verifyEnvelope(JSON.stringify(s.value));
    expect(v.ok && v.value.signerIsAuthor).toBe(true);
  });

  it('attacker key signs with author=<victim did> and ext.signerKey=<attacker did>: verify is ok, author is NOT authenticated', async () => {
    const victim = await authorOf(SEED);
    const attacker = await authorOf(ATTACKER);
    const forged = await port.signEnvelope(await draft({ author: victim, ext: { stream: 'pub', signerKey: attacker } }), ATTACKER);
    expect(forged.ok).toBe(true);
    if (!forged.ok) return;
    const v = await port.verifyEnvelope(JSON.stringify(forged.value));
    expect(v.ok).toBe(true);
    if (!v.ok) return;
    expect(v.value.author).toBe(victim);
    expect(v.value.signerKey).toBe(attacker);
    expect(v.value.signerIsAuthor).toBe(false);
  });

  it('signerKey explicitly equal to author still counts as signerIsAuthor', async () => {
    const author = await authorOf(SEED);
    const s = await port.signEnvelope(await draft({ ext: { stream: 'pub', signerKey: author } }), SEED);
    if (!s.ok) throw new Error('sign failed');
    const v = await port.verifyEnvelope(JSON.stringify(s.value));
    expect(v.ok && v.value.signerIsAuthor).toBe(true);
  });
});

describe('detach shield: caller objects are never mutated, never passed through', () => {
  const snapshot = (d: unknown): string => JSON.stringify(d, (_k, v) => (typeof v === 'number' && !Number.isFinite(v) ? String(v) : v));

  it('unknown top-level keys are REJECTED with PORT_NOT_CANONICAL (contract pin: never silently dropped)', async () => {
    for (const extra of [{ note: 'x' }, { note: undefined }, { meta: new Date(0) }, { cb: () => 1 }, { n: Number.NaN }]) {
      const d = { ...(await draft({ payload: { a: { b: 1 } }, ext: { stream: 'pub', k: { z: 1 } } })), ...extra } as EnvelopeDraft;
      const r = await port.signEnvelope(d, SEED);
      expect(r.ok, JSON.stringify(Object.keys(extra))).toBe(false);
      if (!r.ok) expect(r.error.code).toBe('PORT_NOT_CANONICAL');
      const payload = d.payload as { a: object };
      expect(Object.isFrozen(d.payload)).toBe(false);
      expect(Object.isFrozen(payload.a)).toBe(false);
      expect(Object.isFrozen((d.ext as { k: object }).k)).toBe(false);
    }
  });

  it('a non-JSON value inside a KNOWN key is NOT_CANONICAL and the caller payload is untouched', async () => {
    const payload = { a: { b: 1 }, when: new Date(0) };
    const d = await draft({ payload });
    const r = await port.signEnvelope(d, SEED);
    expect(r.ok === false && r.error.code).toBe('PORT_NOT_CANONICAL');
    expect(Object.isFrozen(payload)).toBe(false);
    expect(Object.isFrozen(payload.a)).toBe(false);
  });

  it('accessor properties are rejected without ever running the getter', async () => {
    let calls = 0;
    const base = await draft();
    const withGetterAuthor = Object.defineProperty({ ...base }, 'author', { enumerable: true, get: () => { calls++; return base.author; } });
    const withGetterPayload = { ...base, payload: Object.defineProperty({}, 'x', { enumerable: true, get: () => { calls++; return 1; } }) };
    for (const d of [withGetterAuthor, withGetterPayload]) {
      const r = await port.signEnvelope(d as EnvelopeDraft, SEED);
      expect(r.ok === false && r.error.code).toBe('PORT_NOT_CANONICAL');
    }
    expect(calls).toBe(0);
  });

  it('non-plain drafts (class instance, array, null, string) are NOT_CANONICAL', async () => {
    class Draftish { v = 1; }
    for (const d of [new Draftish(), [], null, 'x', 5]) {
      const r = await port.signEnvelope(d as unknown as EnvelopeDraft, SEED);
      expect(r.ok === false && r.error.code).toBe('PORT_NOT_CANONICAL');
    }
  });

  it('signing leaves the draft deep-equal to its snapshot and a frozen draft signs fine', async () => {
    const d = await draft({ payload: { nested: { a: 1 }, list: [1, { z: 2 }] }, ext: { stream: 'pub', k: [1] } });
    const before = snapshot(d);
    expect((await port.signEnvelope(d, SEED)).ok).toBe(true);
    expect(snapshot(d)).toBe(before);
    const frozen = Object.freeze({ ...d, payload: Object.freeze({ a: 1 }) });
    expect((await port.signEnvelope(frozen, SEED)).ok).toBe(true);
  });

  it('the signed envelope does not alias the draft: editing the draft payload afterwards changes nothing', async () => {
    const d = await draft({ payload: { nested: { a: 1 } } });
    const r = await port.signEnvelope(d, SEED);
    if (!r.ok) throw new Error('sign failed');
    (d.payload as { nested: { a: number } }).nested.a = 999;
    expect((r.value.payload as { nested: { a: number } }).nested.a).toBe(1);
  });

  it('`ext: undefined` behaves like an absent ext (optional key)', async () => {
    const a = await port.signEnvelope({ ...(await draft()), ext: undefined } as EnvelopeDraft, SEED);
    const { ext: _ext, ...noExt } = await draft();
    const b = await port.signEnvelope(noExt as EnvelopeDraft, SEED);
    expect(a.ok && b.ok).toBe(true);
    if (a.ok && b.ok) expect(a.value).toEqual(b.value);
  });
});

describe('adapter catch blocks are narrowed: only known JCS rejections are protocol verdicts', () => {
  it('known legacy rejection texts => PORT_NOT_CANONICAL', () => {
    for (const m of [
      'Not a JSON value',
      'Non-finite number is not allowed',
      'Lone surrogate is not allowed',
      'Lone surrogate key is not allowed',
      'JSON depth exceeded',
      'Cyclic JSON',
      'Symbols are not allowed',
      'Sparse or decorated array is not allowed',
      'Invalid array element',
      'Not a plain JSON object',
      'toJSON is not allowed',
      'Accessor or non-enumerable property is not allowed',
      'Canonical JSON exceeds maxBytes',
    ]) {
      expect(classifyThrow(new Error(m)), m).toBe('PORT_NOT_CANONICAL');
    }
  });

  it('anything else (unknown message, RangeError, TypeError, non-Error) => PORT_INTERNAL, never a protocol verdict', () => {
    expect(classifyThrow(new Error('something new upstream'))).toBe('PORT_INTERNAL');
    expect(classifyThrow(new RangeError('Invalid maxDepth'))).toBe('PORT_INTERNAL');
    expect(classifyThrow(new TypeError('Not a JSON value'))).toBe('PORT_INTERNAL');
    expect(classifyThrow('Not a JSON value')).toBe('PORT_INTERNAL');
    expect(classifyThrow(undefined)).toBe('PORT_INTERNAL');
  });

  it('canonicalize on real non-JSON input still maps to NOT_CANONICAL through the narrowed path', async () => {
    for (const v of [undefined, Number.NaN, () => 1, 1n, Symbol('s'), new Date(0), { a: undefined }, '\ud800']) {
      const r = await port.canonicalize(v);
      expect(r.ok === false && r.error.code, String(v)).toBe('PORT_NOT_CANONICAL');
    }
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
          expect(v).toEqual({ ok: true, value: { cid: s.value.cid, author, signerKey: author, signerIsAuthor: true } });
          const bad = await port.verifyEnvelope(JSON.stringify({ ...s.value, payload: { title: `${title}!` } }));
          expect(bad.ok === false && bad.error.code).toBe('PORT_CID_MISMATCH');
        },
      ),
      { numRuns: 25, seed: 20261219 },
    );
  });
});

describe('characterization (NOT contract): legacy laxness the port deliberately leaves unpinned', () => {
  it('lists createdAt/prev/seq values legacy accepts today, each documented with a reason', () => {
    expect(UNPINNED_LEGACY_BEHAVIOURS.length).toBeGreaterThanOrEqual(6);
    expect(new Set(UNPINNED_LEGACY_BEHAVIOURS.map((u) => u.id)).size).toBe(UNPINNED_LEGACY_BEHAVIOURS.length);
    for (const u of UNPINNED_LEGACY_BEHAVIOURS) expect(u.why.length, u.id).toBeGreaterThan(20);
  });

  it('legacy-ts accepts every listed value on sign and on verify (if this fails, legacy got stricter: re-decide the pin)', async () => {
    for (const u of UNPINNED_LEGACY_BEHAVIOURS) {
      const d = { ...(await draft()), seq: 2, [u.field]: u.value } as EnvelopeDraft;
      const s = await port.signEnvelope(d, SEED);
      expect(s.ok, `sign ${u.id}`).toBe(true);
      if (!s.ok) continue;
      const v = await port.verifyEnvelope(JSON.stringify(s.value));
      expect(v.ok, `verify ${u.id}`).toBe(true);
    }
  });
});
